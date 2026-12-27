// Random access to one encrypted file: chunk cache, range streaming, export.
import { type Bytes, toHex } from './bytes'
import { core, type FileContext, type Manifest } from './core'
import { ObscuraError } from './errors'
import type { FileKeys } from './keys'
import type { PartName } from './layout'
import { exportChunks, openChunk } from './pipeline'
import type { StreamReply, StreamRequest } from './stream'

/** Decrypted chunks kept per open file. Bounds memory during playback. */
const CACHED_CHUNKS = 6
/** Sent as fast as the player asks before pacing starts. */
const BURST_BYTES = 24 * 1024 * 1024
const MIN_BYTES_PER_SECOND = 2 * 1024 * 1024
/** How far ahead of the average bitrate a paced stream may run. */
const PACE_FACTOR = 4
/** An export that nobody asks for more of is over after this time. */
const ABANDONED_MS = 2 * 60_000

/** Counts decrypted bytes held by the pipeline, to prove that they stay bounded. */
export class Gauge {
  current = 0
  peak = 0
  add(bytes: number): void {
    this.current += bytes
    this.peak = Math.max(this.peak, this.current)
  }
}

export class OpenFile {
  readonly #chunks = new Map<number, { data: Promise<Bytes>; size: number }>()

  constructor(
    readonly fileId: string,
    readonly context: FileContext,
    readonly manifest: Manifest,
    private readonly keys: FileKeys,
    private readonly load: (name: PartName, signal?: AbortSignal) => Promise<Bytes>,
    private readonly gauge: Gauge,
  ) {}

  get size(): number {
    return this.context.originalLength
  }

  /** Fetches, authenticates and decrypts one chunk, or returns the cached copy. */
  chunk(index: number): Promise<Bytes> {
    const cached = this.#chunks.get(index)
    if (cached) {
      this.#chunks.delete(index)
      this.#chunks.set(index, cached)
      return cached.data
    }
    const size = this.context.chunkLength(index)
    const data = this.fetchChunk(index)
    this.gauge.add(size)
    this.#chunks.set(index, { data, size })
    data.catch(() => this.#evict(index))
    for (const oldest of this.#chunks.keys()) {
      if (this.#chunks.size <= CACHED_CHUNKS) break
      this.#evict(oldest)
    }
    return data
  }

  /** The same without caching, for reads that touch every chunk once. */
  async fetchChunk(index: number, signal?: AbortSignal): Promise<Bytes> {
    const object = await this.load(index, signal)
    return openChunk(this.manifest, this.context, this.keys, index, object)
  }

  close(): void {
    for (const index of [...this.#chunks.keys()]) this.#evict(index)
  }

  #evict(index: number): void {
    const entry = this.#chunks.get(index)
    if (!entry) return
    this.#chunks.delete(index)
    this.gauge.add(-entry.size)
  }

  /** Every original chunk in order, ending with the verified file digest. */
  async *export(signal?: AbortSignal): AsyncGenerator<Bytes, string> {
    const verifier = new core.ExportVerifier(this.manifest)
    const { chunkCount } = this.context
    // One chunk of read-ahead keeps the network busy while a chunk is consumed.
    let ahead: { index: number; data: Promise<Bytes> } | undefined
    const open = (index: number) => {
      const current = ahead?.index === index ? ahead.data : this.fetchChunk(index, signal)
      ahead = undefined
      if (index + 1 < chunkCount) {
        const data = this.fetchChunk(index + 1, signal)
        data.catch(() => {})
        ahead = { index: index + 1, data }
      }
      return current
    }
    return toHex(yield* exportChunks(this.manifest, verifier, open))
  }
}

/** Parses a single `Range: bytes=` header. Null means it cannot be satisfied. */
export function parseRange(
  header: string | null,
  size: number,
): { start: number; end: number; partial: boolean } | null {
  if (!header) return { start: 0, end: size, partial: false }
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || (!match[1] && !match[2])) return null
  let start = Number(match[1])
  let end = match[2] ? Number(match[2]) + 1 : size
  if (!match[1]) {
    start = Math.max(0, size - Number(match[2]))
    end = size
  }
  end = Math.min(end, size)
  return start < end ? { start, end, partial: true } : null
}

/** A film for the media element, which asks for any range of it. */
export interface MediaStream {
  fileId: string
  file: OpenFile
  mime: string
  durationMs: number
}

/** A file for the browser to save, always sent whole. */
export interface Download {
  fileId: string
  size: number
  mime: string
  downloadName: string
  pieces(signal: AbortSignal): AsyncGenerator<Bytes, void>
  /** Told when it starts, and once how it ended. */
  onExported(outcome: ExportOutcome): void
}

export type ExportOutcome = 'started' | 'done' | 'failed' | 'cancelled'

/**
 * Answers one HTTP request over a message port. Only the
 * chunks the range needs are fetched, and nothing is sent before it has been
 * authenticated.
 */
export async function serveStream(
  stream: MediaStream | Download,
  range: string | null,
  port: MessagePort,
): Promise<void> {
  const { mime } = stream
  const download = 'pieces' in stream ? stream : undefined
  const size = 'pieces' in stream ? stream.size : stream.file.size
  const post = (reply: StreamReply, transfer: Transferable[] = []) =>
    port.postMessage(reply, transfer)
  // An export is always sent whole, whatever was asked for.
  const wanted = parseRange(download ? null : range, size)
  const head = { type: 'head', size, mime } as const
  if (!wanted) {
    post({ ...head, status: 416, start: 0, end: 0 })
    port.close()
    return
  }
  const { start, end, partial } = wanted
  const abort = new AbortController()
  const pieces =
    'pieces' in stream ? stream.pieces(abort.signal) : rangePieces(stream.file, start, end)
  const pace = 'pieces' in stream ? undefined : createPace(stream)

  download?.onExported('started')

  // A download whose service worker was ended never says so. It just stops asking.
  let idle: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    clearTimeout(idle)
    if (abort.signal.aborted) return
    abort.abort()
    void pieces.return(undefined as never)
    port.close()
    download?.onExported('cancelled')
  }
  const watch = () => {
    clearTimeout(idle)
    if (download) idle = setTimeout(stop, ABANDONED_MS)
  }

  let queue = Promise.resolve()
  const next = async () => {
    try {
      const { done, value } = await pieces.next()
      if (abort.signal.aborted) return
      if (done) {
        post({ type: 'end' })
        port.close()
        download?.onExported('done')
        return
      }
      const bytes = value.buffer as ArrayBuffer
      await pace?.(bytes.byteLength, abort.signal)
      if (abort.signal.aborted) return
      post({ type: 'data', bytes }, [bytes])
      watch()
    } catch {
      if (!abort.signal.aborted) {
        post({ type: 'error' })
        download?.onExported('failed')
      }
      port.close()
    }
  }
  port.onmessage = ({ data }: MessageEvent<StreamRequest>) => {
    if (data !== 'pull') return stop()
    clearTimeout(idle)
    queue = queue.then(next)
  }
  post({
    ...head,
    status: partial ? 206 : 200,
    start,
    end,
    ...(download ? { downloadName: download.downloadName } : {}),
  })
  watch()
}

async function* rangePieces(
  file: OpenFile,
  start: number,
  end: number,
): AsyncGenerator<Bytes, void> {
  const plan = file.context.mapRange(start, end)
  for (let at = 0; at < plan.length; at += 3) {
    const [index, skip, take] = plan.subarray(at, at + 3) as unknown as [number, number, number]
    const data = file.chunk(index)
    // Read ahead by one chunk, but only within what the player asked for.
    const following = plan[at + 3]
    if (following !== undefined) file.chunk(following).catch(() => {})
    yield (await data).slice(skip, skip + take)
  }
}

/** The verified original, chunk by chunk. */
export async function* exportPieces(
  file: OpenFile,
  signal: AbortSignal,
): AsyncGenerator<Bytes, void> {
  for await (const chunk of file.export(signal)) {
    // Inflated chunks and full frames own their buffer; padded ones are views.
    yield chunk.byteLength === chunk.buffer.byteLength ? chunk : chunk.slice()
  }
}

/**
 * Some browsers read a service worker stream eagerly instead of applying back
 * pressure. Without a limit that would decrypt a whole film into memory.
 */
function createPace({ file, durationMs }: MediaStream) {
  if (!durationMs) return undefined
  const average = (file.size / durationMs) * 1000
  const rate = Math.max(MIN_BYTES_PER_SECOND, average * PACE_FACTOR)
  const startedAt = performance.now()
  let sent = 0
  return async (bytes: number, signal: AbortSignal) => {
    const due = ((sent - BURST_BYTES) / rate) * 1000
    sent += bytes
    const wait = due - (performance.now() - startedAt)
    if (wait > 0) await sleep(wait, signal)
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish)
  })
}

/** Digest of a file the user picked, for comparing an export with its original. */
export async function hashFile(file: Blob, signal?: AbortSignal): Promise<string> {
  const step = 4 * 1024 * 1024
  const hasher = new core.FileHasher()
  for (let offset = 0; offset < file.size; offset += step) {
    signal?.throwIfAborted()
    let bytes: ArrayBuffer
    try {
      bytes = await file.slice(offset, offset + step).arrayBuffer()
    } catch {
      hasher.free()
      throw new ObscuraError('source_unreadable')
    }
    hasher.update(new Uint8Array(bytes))
  }
  return toHex(hasher.finish())
}
