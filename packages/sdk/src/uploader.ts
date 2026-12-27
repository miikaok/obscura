// Sends an encrypted import to the storage. It works from the outbox alone and
// has no access to any key: whatever happens in here, only ciphertext leaves.
import { fromBase64Url, sha256, toBase64Url } from './bytes'
import { ObscuraError } from './errors'
import { type PartName, Revision, type VaultFolder } from './layout'
import type { Outbox, OutboxEntry, SealedPart } from './outbox'

const IN_FLIGHT = 4

export interface UploadProgress {
  doneBytes: number
  totalBytes: number
  uploadedChunks: number
  /** Chunks the storage already had. */
  skippedChunks: number
}

/** What the owner's devices have said about an item, as far as it is proven. */
export type Verdict = 'unknown' | 'stored' | 'deleted' | 'cancelled'

export interface UploadContext {
  folder: VaultFolder
  outbox: Outbox
  /** Asks the storage, and checks the answer with the keys that are missing here. */
  verdict(signal: AbortSignal): Promise<Verdict>
  onProgress(progress: UploadProgress): void
  hold(bytes: number): void
  signal: AbortSignal
}

/**
 * Publishes the item once every part is confirmed. Another device may give up
 * the import at the same time. Both sides first write what they do and then
 * look at what the other one wrote, so at least one of them notices.
 */
export async function upload(
  { folder, outbox, verdict, onProgress, hold, signal }: UploadContext,
  entry: OutboxEntry,
): Promise<Exclude<Verdict, 'unknown'>> {
  const { fileId, recordId, sealed } = entry
  if (!sealed) throw new ObscuraError('unexpected')
  const complete = (there: Map<PartName, number>) =>
    sealed.parts.every(({ name, size }) => there.get(name) === size)
  if (entry.announced) {
    const earlier = await verdict(signal)
    // A record alone does not prove that the parts are still there.
    const whole = earlier !== 'stored' || complete(await folder.parts(recordId, signal))
    if (earlier !== 'unknown' && whole) return earlier
  } else {
    entry.announced = true
    await outbox.update(entry)
  }
  await folder.putRecord(recordId, Revision.Draft, entry.draft, signal)
  const there = await folder.parts(recordId, signal)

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
      await folder.putPart(recordId, part.name, bytes, fromBase64Url(part.checksum), active)
      advance(part, 'uploadedChunks')
    } finally {
      hold(-part.size)
    }
  }

  const sending = new Set<Promise<void>>()
  try {
    for (const part of sealed.parts) {
      // The storage only accepted it because its digest was right.
      if (there.get(part.name) === part.size) {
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

  if (!complete(await folder.parts(recordId, signal))) {
    const reason = await verdict(signal)
    if (reason !== 'unknown') return reason
    throw new ObscuraError('incomplete')
  }
  await folder.putRecord(recordId, Revision.Published, sealed.record, signal)
  const outcome = await verdict(signal)
  // It has to show the record that was just written.
  if (outcome === 'unknown') throw new ObscuraError('integrity')
  if (outcome === 'stored') await folder.removeRecord(recordId, Revision.Draft).catch(() => {})
  return outcome
}
