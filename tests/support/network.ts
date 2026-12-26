// Serves the built app and a storage, both from memory and on ports of their
// own, as a browser would find them on the internet. Records what really crosses
// the network, including worker requests that Playwright cannot see in WebKit,
// and interrupts it the way a phone does.
import { readFileSync, statSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { allowStorage, type StoragePlace } from '../../apps/web/build/storage.ts'
import { FakeS3, S3 } from './s3.ts'

export interface Exchange {
  to: 'app' | 'storage'
  method: string
  /** For the storage: the name of the object, or the query of a listing. */
  path: string
  headers: IncomingHttpHeaders
  body: Buffer
  status?: number
  responseHeaders?: Headers
}
export interface NetworkOptions {
  port?: number
  capBytes?: number | null
  /** Address of a real bucket, to use instead of the one in memory. */
  bucket?: string | undefined
}

const DIST = fileURLToPath(new URL('../../apps/web/dist', import.meta.url))
const BUCKET = '/obscura-objects'
const TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
}

const isChunkUpload = ({ to, method, path }: Exchange) =>
  to === 'storage' && method === 'PUT' && /\/files\/[^/]+\/\d{5}$/.test(path)

const listen = async (server: Server, port: number) => {
  await new Promise<void>((ready) => server.listen(port, '127.0.0.1', ready))
  return (server.address() as AddressInfo).port
}

export class Network {
  readonly exchanges: Exchange[] = []
  /** Requests for which the other side pretends to have nothing. */
  missing: (exchange: Exchange) => boolean = () => false
  /** Changes an answer of the storage on its way, as a dishonest one would. */
  rewrite: ((exchange: Exchange, body: string) => string) | undefined
  url = ''
  storage = new FakeS3()
  readonly #servers = (['app', 'storage'] as const).map((to) => this.#server(to))
  #place: StoragePlace | undefined
  #online = true
  #held:
    | { allowed: number; matches: (exchange: Exchange) => boolean; waiting: (() => void)[] }
    | undefined

  static async start({ port = 0, capBytes = null, bucket }: NetworkOptions = {}): Promise<Network> {
    const network = new Network()
    const [app, storage] = network.#servers as [Server, Server]
    network.url = `http://localhost:${await listen(app, port)}`
    if (bucket) {
      network.#place = { url: bucket, region: '', capBytes }
      return network
    }
    const url = `http://localhost:${await listen(storage, port && port + 1)}${BUCKET}`
    network.storage = new FakeS3({ url, origin: network.url })
    network.#place = { url, region: S3.region, capBytes }
    return network
  }

  #server(to: Exchange['to']): Server {
    return createServer((incoming, outgoing) => {
      const chunks: Buffer[] = []
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
      incoming.on('error', () => {})
      incoming.on('end', () => {
        const exchange: Exchange = {
          to,
          method: incoming.method ?? 'GET',
          path: incoming.url ?? '/',
          headers: incoming.headers,
          body: Buffer.concat(chunks),
        }
        this.#carry(exchange, outgoing).catch(() => outgoing.destroy())
      })
    })
  }

  async #carry(exchange: Exchange, outgoing: ServerResponse): Promise<void> {
    const address = exchange.path
    if (exchange.to === 'storage') exchange.path = address.slice(BUCKET.length)
    if (exchange.method !== 'OPTIONS') {
      this.exchanges.push(exchange)
      const held = this.#held
      if (held?.matches(exchange) && --held.allowed < 0) {
        await new Promise<void>((go) => held.waiting.push(go))
      }
    }
    if (!this.#online || outgoing.destroyed) {
      outgoing.destroy()
      return
    }
    const response =
      exchange.to === 'app' ? this.#serve(exchange) : await this.#store(exchange, address)
    exchange.status = response.status
    exchange.responseHeaders = response.headers
    let body = Buffer.from(await response.arrayBuffer())
    if (this.rewrite && exchange.to === 'storage') {
      const original = body.toString()
      const changed = this.rewrite(exchange, original)
      if (changed !== original) body = Buffer.from(changed)
    }
    const headers = { ...Object.fromEntries(response.headers), 'content-length': `${body.length}` }
    outgoing.writeHead(response.status, headers).end(body)
  }

  async #store(exchange: Exchange, address: string): Promise<Response> {
    const { method, headers, body } = exchange
    if (method !== 'OPTIONS' && this.missing(exchange)) {
      const allowed = { 'access-control-allow-origin': this.url }
      return new Response(null, { status: 404, headers: allowed })
    }
    return this.storage.handle({
      method,
      url: new URL(address, this.storage.url).href,
      headers: Object.entries(headers).map(([name, value]) => [name, `${value}`]),
      arrayBuffer: async () => Uint8Array.from(body).buffer,
    })
  }

  /** As the host of the app does: files, and the headers that belong to them. */
  #serve(exchange: Exchange): Response {
    const { pathname } = new URL(exchange.path, this.url)
    const place = this.#place as StoragePlace
    const headers = headersFor(pathname, place)
    if (this.missing(exchange)) return new Response(null, { status: 404, headers })
    if (pathname === '/storage.json') return Response.json(place, { headers })
    const file = join(DIST, normalize(pathname === '/' ? '/index.html' : pathname))
    if (!file.startsWith(DIST) || !statSync(file, { throwIfNoEntry: false })?.isFile()) {
      return new Response(null, { status: 404, headers })
    }
    headers.set('content-type', TYPES[extname(file)] ?? 'application/octet-stream')
    return new Response(readFileSync(file), { headers })
  }

  get chunkUploads(): Exchange[] {
    return this.exchanges.filter(isChunkUpload)
  }

  /** What was sent to the storage and is there, by name. */
  get objects(): Map<string, Buffer> {
    return this.storage.objects
  }

  /** Lets `count` more of these requests through and holds the others. */
  holdAfter(count: number, matches = isChunkUpload): void {
    this.#held = { allowed: count, matches, waiting: [] }
  }

  release(): void {
    const waiting = this.#held?.waiting ?? []
    this.#held = undefined
    for (const go of waiting) go()
  }

  setOnline(online: boolean): void {
    this.#online = online
    if (!online) for (const server of this.#servers) server.closeAllConnections()
  }

  stop(): void {
    this.release()
    for (const server of this.#servers) {
      server.closeAllConnections()
      server.close()
    }
  }
}

/** Applies the rules in `_headers` the way Cloudflare does. */
function headersFor(path: string, place: StoragePlace): Headers {
  const headers = new Headers()
  // A build for a deployment names its bucket already.
  const text = readFileSync(join(DIST, '_headers'), 'utf8').replace(
    /connect-src 'self'[^;]*;/,
    "connect-src 'self';",
  )
  for (const rule of allowStorage(text, place).split(/\n(?=\/)/)) {
    const [pattern = '', ...lines] = rule.split('\n')
    const matches = new RegExp(`^${pattern.trim().replaceAll('.', '\\.').replaceAll('*', '.*')}$`)
    if (!matches.test(path)) continue
    for (const line of lines) {
      const at = line.indexOf(':')
      if (at > 0) headers.set(line.slice(0, at).trim(), line.slice(at + 1).trim())
    }
  }
  return headers
}
