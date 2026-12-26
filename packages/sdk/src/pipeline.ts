// Chunk pipeline shared by the app and the benchmark. No network, no state:
// memory is bounded by one chunk per step, whatever the size of the file.
import { type Bytes, sha256, wipe } from './bytes'
import { type FileContext, type ImporterLike, Kind, type Manifest, type VerifierLike } from './core'
import { asObscuraError, ObscuraError } from './errors'
import { type FileKeys, openFileObject, sealFileObject } from './keys'

const CODEC_RAW = 0
const CODEC_DEFLATE = 1
/** Formats that are usually stored without compression of their own. */
const COMPRESSIBLE = new Set([
  'image/bmp',
  'image/x-ms-bmp',
  'image/svg+xml',
  'image/tiff',
  'image/x-portable-pixmap',
])

export interface SealedChunk {
  index: number
  object: Bytes
  checksum: Bytes
}

export async function readChunk(file: Blob, context: FileContext, index: number): Promise<Bytes> {
  const offset = context.chunkOffset(index)
  const length = context.chunkLength(index)
  let bytes: Bytes
  try {
    bytes = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer())
  } catch {
    throw new ObscuraError('source_unreadable')
  }
  if (bytes.length !== length) throw new ObscuraError('source_changed')
  return bytes
}

/** Reads, digests, optionally compresses, pads and encrypts one chunk. */
export async function sealChunk(
  file: Blob,
  context: FileContext,
  keys: FileKeys,
  importer: ImporterLike,
  index: number,
): Promise<SealedChunk> {
  const original = await readChunk(file, context, index)
  importer.absorb(index, original)
  const compressed = COMPRESSIBLE.has(file.type) ? await deflate(original) : undefined
  const payload = compressed ?? original
  const frame = pad(payload, context.paddedLength(payload.length))
  const object = await sealFileObject(keys, context, Kind.Chunk, index, frame)
  const checksum = await sha256(object)
  importer.recordSealed(index, compressed ? CODEC_DEFLATE : CODEC_RAW, payload.length, checksum)
  wipe(original, compressed, frame)
  return { index, object, checksum }
}

/** Verifies, decrypts and decodes one chunk. Returns exactly the original bytes. */
export async function openChunk(
  manifest: Manifest,
  context: FileContext,
  keys: FileKeys,
  index: number,
  object: Bytes,
): Promise<Bytes> {
  try {
    manifest.verifySealed(index, object.length, await sha256(object))
  } catch (error) {
    throw new ObscuraError('integrity', undefined, error instanceof Error ? error.message : '')
  }
  const frame = await openFileObject(keys, context, Kind.Chunk, index, object)
  const payload = frame.subarray(0, manifest.payloadLength(index))
  const length = context.chunkLength(index)
  if (manifest.codec(index) === CODEC_DEFLATE) return inflate(payload, length)
  if (payload.length !== length) throw new ObscuraError('integrity')
  return payload
}

/** Runs every chunk through `openChunk` and the whole-file digest, in order. */
export async function* exportChunks(
  manifest: Manifest,
  verifier: VerifierLike,
  open: (index: number) => Promise<Bytes>,
): AsyncGenerator<Bytes, Uint8Array> {
  const { chunkCount } = manifest.context
  for (let index = 0; index < chunkCount; index++) {
    const chunk = await open(index)
    try {
      verifier.absorb(index, chunk)
    } catch (error) {
      throw asObscuraError(error, 'integrity')
    }
    yield chunk
  }
  try {
    return verifier.finish()
  } catch (error) {
    throw new ObscuraError('integrity', undefined, error instanceof Error ? error.message : '')
  }
}

function pad(payload: Bytes, length: number): Bytes {
  if (payload.length === length) return payload
  const frame = new Uint8Array(length)
  frame.set(payload)
  return frame
}

/** Returns undefined unless compression saves at least 5%. */
async function deflate(original: Bytes): Promise<Bytes | undefined> {
  const stream = new Blob([original]).stream().pipeThrough(new CompressionStream('deflate-raw'))
  const compressed = new Uint8Array(await new Response(stream).arrayBuffer())
  return compressed.length < original.length * 0.95 ? compressed : undefined
}

/** Inflates into a buffer of the authenticated length and refuses to exceed it. */
async function inflate(payload: Bytes, length: number): Promise<Bytes> {
  const out = new Uint8Array(length)
  let offset = 0
  try {
    const stream = new Blob([payload]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
    const reader = stream.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (offset + value.length > length) {
        await reader.cancel()
        throw new ObscuraError('integrity')
      }
      out.set(value, offset)
      offset += value.length
    }
  } catch {
    throw new ObscuraError('integrity')
  }
  if (offset !== length) throw new ObscuraError('integrity')
  return out
}
