// Sits between the browser and the app. Records what really crosses the
// network, including worker requests that Playwright cannot see in WebKit, and
// interrupts it the way a phone does.
import { createServer, type IncomingHttpHeaders, request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface Exchange {
  method: string
  path: string
  headers: IncomingHttpHeaders
  body: Buffer
  status?: number
  responseHeaders?: IncomingHttpHeaders
}

const isChunkUpload = ({ method, path }: Exchange) => method === 'PUT' && /\/parts\/\d+$/.test(path)

export class Network {
  readonly exchanges: Exchange[] = []
  /** Requests for which the server pretends to have nothing. */
  missing: (exchange: Exchange) => boolean = () => false
  /** Changes an answer on its way, as a dishonest server would. */
  rewrite: ((exchange: Exchange, body: string) => string) | undefined
  #server: Server
  #online = true
  #held:
    | { allowed: number; matches: (exchange: Exchange) => boolean; waiting: (() => void)[] }
    | undefined

  private constructor(private readonly target: URL) {
    this.#server = createServer((incoming, outgoing) => {
      const chunks: Buffer[] = []
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
      incoming.on('error', () => {})
      incoming.on('end', async () => {
        const exchange: Exchange = {
          method: incoming.method ?? 'GET',
          path: incoming.url ?? '/',
          headers: incoming.headers,
          body: Buffer.concat(chunks),
        }
        this.exchanges.push(exchange)
        if (this.missing(exchange)) return outgoing.writeHead(404).end()
        const held = this.#held
        if (held?.matches(exchange) && --held.allowed < 0) {
          await new Promise<void>((go) => held.waiting.push(go))
        }
        if (!this.#online || outgoing.destroyed) return outgoing.destroy()
        const forward = request(
          {
            host: this.target.hostname,
            port: this.target.port,
            method: exchange.method,
            path: exchange.path,
            // A rewrite needs the answer as it is, not compressed.
            headers: this.rewrite
              ? { ...exchange.headers, 'accept-encoding': 'identity' }
              : exchange.headers,
          },
          (response) => {
            exchange.status = response.statusCode ?? 0
            exchange.responseHeaders = response.headers
            const { rewrite } = this
            if (!rewrite || !exchange.path.startsWith('/api/')) {
              outgoing.writeHead(exchange.status, response.headers)
              return response.pipe(outgoing)
            }
            const parts: Buffer[] = []
            response.on('data', (part: Buffer) => parts.push(part))
            response.on('end', () => {
              const original = Buffer.concat(parts)
              const changed = rewrite(exchange, original.toString())
              const body = changed === original.toString() ? original : Buffer.from(changed)
              const { 'transfer-encoding': _, ...headers } = response.headers
              if (exchange.status !== 204) headers['content-length'] = `${body.length}`
              outgoing.writeHead(exchange.status ?? 500, headers)
              outgoing.end(body)
            })
          },
        )
        forward.on('error', () => outgoing.destroy())
        forward.end(exchange.body)
      })
    })
  }

  static async start(target: string): Promise<Network> {
    const network = new Network(new URL(target))
    await new Promise<void>((ready) => network.#server.listen(0, '127.0.0.1', ready))
    return network
  }

  get url(): string {
    return `http://localhost:${(this.#server.address() as AddressInfo).port}`
  }

  get chunkUploads(): Exchange[] {
    return this.exchanges.filter(isChunkUpload)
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
    if (!online) this.#server.closeAllConnections()
  }

  stop(): void {
    this.release()
    this.#server.closeAllConnections()
    this.#server.close()
  }
}
