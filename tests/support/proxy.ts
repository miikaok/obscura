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
            headers: exchange.headers,
          },
          (response) => {
            exchange.status = response.statusCode ?? 0
            exchange.responseHeaders = response.headers
            outgoing.writeHead(exchange.status, response.headers)
            response.pipe(outgoing)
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
