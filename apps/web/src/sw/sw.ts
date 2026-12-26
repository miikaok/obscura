/// <reference lib="webworker" />
// Two jobs: keep the public app shell available offline, and answer the media
// element's range requests with bytes the vault worker has decrypted. Vault
// responses pass through here and are never cached.
import type { StreamHead, StreamReply, StreamRequest } from '@obscura/sdk/stream'

declare const self: ServiceWorkerGlobalScope
/** `[url, integrity]` of every shell asset, filled in by the build. */
declare const __SHELL__: [string, string][]
declare const __VERSION__: string

const CACHE = `shell-${__VERSION__}`
const MEDIA = '/_media/'
const HEAD_TIMEOUT_MS = 20_000
const shell = new Set(__SHELL__.map(([url]) => url))
/** Streams being answered now, so that a lock can cut them off. */
const live = new Set<() => void>()

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE)
      await Promise.all(
        __SHELL__.map(async ([url, integrity]) => {
          const response = await fetch(url, { integrity, cache: 'no-cache', credentials: 'omit' })
          if (!response.ok) throw new Error('shell')
          await cache.put(url, response)
        }),
      )
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name)
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('message', ({ data }) => {
  if (data?.type !== 'lock') return
  for (const stop of live) stop()
  live.clear()
})

self.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (url.origin !== self.location.origin || request.method !== 'GET') return
  if (url.pathname.startsWith(MEDIA)) {
    const token = url.pathname.slice(MEDIA.length)
    event.respondWith(serveMedia(token, request.headers.get('range'), event.clientId))
  } else if (request.mode === 'navigate') {
    if (url.pathname === '/') event.respondWith(fromShell(request, '/'))
  } else if (shell.has(url.pathname)) {
    event.respondWith(fromShell(request, url.pathname))
  }
  // Everything else, the storage above all, goes to the network untouched.
})

async function fromShell(request: Request, path: string): Promise<Response> {
  const cache = await caches.open(CACHE)
  return (await cache.match(path)) ?? fetch(request)
}

// ── Media relay ──────────────────────────────────────────────────────────────

const refused = (status: number) =>
  new Response(null, { status, headers: { 'cache-control': 'no-store' } })

async function serveMedia(
  token: string,
  range: string | null,
  clientId: string,
): Promise<Response> {
  // Usually the requesting page. A download has no client, so ask each in turn:
  // only the page that created the random token can answer.
  const pages = await self.clients.matchAll({ type: 'window' })
  const clients = pages.toSorted((a, b) => Number(b.id === clientId) - Number(a.id === clientId))
  for (const client of clients) {
    const { port1: port, port2 } = new MessageChannel()
    client.postMessage({ type: 'stream', token, range }, [port2])
    const head = await receive(port, HEAD_TIMEOUT_MS)
    if (head?.type === 'head') return respond(head, port)
    port.close()
  }
  return refused(410)
}

function receive(port: MessagePort, timeoutMs?: number): Promise<StreamReply | undefined> {
  return new Promise((resolve) => {
    const timer = timeoutMs ? setTimeout(() => resolve(undefined), timeoutMs) : undefined
    port.onmessage = ({ data }: MessageEvent<StreamReply>) => {
      clearTimeout(timer)
      resolve(data)
    }
  })
}

function respond(head: StreamHead, port: MessagePort): Response {
  const { status, size, start, end, mime, downloadName } = head
  const headers = new Headers({
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'content-length': `${end - start}`,
    'content-security-policy': "default-src 'none'; sandbox",
    'content-type': mime,
    'cross-origin-resource-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
  })
  if (status === 416) {
    headers.set('content-range', `bytes */${size}`)
    return new Response(null, { status, headers })
  }
  if (status === 206) headers.set('content-range', `bytes ${start}-${end - 1}/${size}`)
  if (downloadName) {
    const name = encodeURIComponent(downloadName).replace(
      /['()*]/g,
      (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    )
    headers.set('content-disposition', `attachment; filename*=UTF-8''${name}`)
  }

  const ask = (request: StreamRequest) => port.postMessage(request)
  let stop = () => {}
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        stop = () => {
          controller.error(new Error('locked'))
          port.close()
        }
        live.add(stop)
      },
      async pull(controller) {
        const reply = receive(port)
        ask('pull')
        const message = await reply
        if (message?.type === 'data') return controller.enqueue(new Uint8Array(message.bytes))
        live.delete(stop)
        port.close()
        if (message?.type === 'end') controller.close()
        else controller.error(new Error('stream'))
      },
      cancel() {
        live.delete(stop)
        ask('cancel')
      },
    },
    { highWaterMark: 0 },
  )
  return new Response(body, { status, headers })
}
