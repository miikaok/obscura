// Sends an encrypted import to the server. It works from the outbox alone and
// has no access to any key: whatever happens in here, only ciphertext leaves.
import type { ApiClient } from './api'
import { fromBase64Url, toBase64Url } from './bytes'
import { ObscuraError } from './errors'
import { sha256 } from './keys'
import type { Outbox, OutboxEntry, SealedPart } from './outbox'

const IN_FLIGHT = 4

export interface UploadProgress {
  doneBytes: number
  totalBytes: number
  uploadedChunks: number
  /** Chunks the server already had. */
  skippedChunks: number
}

export async function upload(
  api: ApiClient,
  outbox: Outbox,
  entry: OutboxEntry,
  onProgress: (progress: UploadProgress) => void,
  hold: (bytes: number) => void,
  signal: AbortSignal,
): Promise<void> {
  const { fileId, recordId, chunkCount, partBytes, sealed } = entry
  if (!sealed) throw new ObscuraError('unexpected')
  if (!entry.announced) {
    entry.announced = true
    await outbox.update(entry)
  }
  const request = { id: fileId, recordId, chunkCount, partBytes, record: entry.draft }
  await api.createUpload(request, signal)
  const confirmed = await api.confirmedParts(fileId, signal)

  const progress: UploadProgress = {
    doneBytes: 0,
    totalBytes: sealed.parts.reduce((sum, { size }) => sum + size, 0),
    uploadedChunks: 0,
    skippedChunks: 0,
  }
  onProgress({ ...progress })
  const advance = (part: SealedPart, kind: 'uploadedChunks' | 'skippedChunks') => {
    if (typeof part.name === 'number') progress[kind]++
    progress.doneBytes += part.size
    onProgress({ ...progress })
  }

  const failure = new AbortController()
  const active = AbortSignal.any([signal, failure.signal])
  const send = async (part: SealedPart) => {
    hold(part.size)
    try {
      const bytes = await outbox.read(fileId, part.name)
      // Storage of a browser can lose or damage what it was given.
      if (!bytes || toBase64Url(await sha256(bytes)) !== part.checksum) {
        throw new ObscuraError('local_copy_damaged')
      }
      await api.putPart(fileId, part.name, bytes, fromBase64Url(part.checksum), active)
      advance(part, 'uploadedChunks')
    } finally {
      hold(-part.size)
    }
  }

  const sending = new Set<Promise<void>>()
  try {
    for (const part of sealed.parts) {
      const existing = confirmed.get(String(part.name))
      if (existing !== undefined) {
        if (existing !== part.checksum) throw new ObscuraError('integrity')
        advance(part, 'skippedChunks')
        continue
      }
      while (sending.size >= IN_FLIGHT) await Promise.race(sending)
      active.throwIfAborted()
      const task = send(part)
        .catch((error: unknown) => {
          failure.abort(error)
          throw error
        })
        .finally(() => sending.delete(task))
      task.catch(() => {})
      sending.add(task)
    }
    await Promise.all(sending)
    active.throwIfAborted()
  } catch (error) {
    failure.abort(error)
    await Promise.allSettled(sending)
    throw error
  }
  await api.publish(fileId, sealed.record, signal)
}
