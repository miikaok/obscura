// Runs imports one after another and tracks what the user needs to see.
import { type ImportProgress, type MediaDetails, ObscuraError } from '@obscura/sdk'
import { Store } from '../lib/store'
import { describeMedia, mediaType } from '../media/describe'
import type { VaultSession } from './vault-session'

export type TransferState = 'waiting' | 'preparing' | 'uploading' | 'paused' | 'failed'

export interface Transfer {
  key: string
  name: string
  state: TransferState
  doneBytes: number
  totalBytes: number
  skippedChunks: number
  uploadedChunks: number
  error?: ObscuraError
  /** Known once the server has reserved the upload. */
  fileId?: string
}

interface Job {
  key: string
  file: File
  fileId?: string
  details?: MediaDetails
}

export class TransferQueue {
  readonly list = new Store<readonly Transfer[]>([])
  /** Bytes of imports that have left the list since it was last empty. */
  readonly finishedBytes = new Store(0)
  readonly #jobs = new Map<string, Job>()
  #running: { key: string; abort: AbortController } | undefined
  #nextKey = 1

  constructor(private readonly session: VaultSession) {}

  /** Files that are not photos or videos are returned instead of queued. */
  add(files: Iterable<File>): File[] {
    const refused: File[] = []
    for (const file of files) {
      if (mediaType(file)) this.#enqueue(file)
      else refused.push(file)
    }
    void this.#run()
    return refused
  }

  /** Continues an import from an earlier session with the file chosen again. */
  async resume(fileId: string, file: File): Promise<void> {
    await this.session.vault.attachSource(fileId, file)
    this.session.library.set((current) => ({
      ...current,
      pending: current.pending.filter((entry) => entry.fileId !== fileId),
    }))
    this.#enqueue(file, fileId)
    void this.#run()
  }

  retry(key: string): void {
    this.#update(key, { state: 'waiting' })
    void this.#run()
  }

  async cancel(key: string): Promise<void> {
    if (this.#running?.key === key) this.#running.abort.abort()
    const fileId = this.#jobs.get(key)?.fileId
    this.#remove(key)
    if (fileId) await this.session.discard(fileId)
  }

  progress({ fileId, ...progress }: ImportProgress): void {
    this.list.set((list) =>
      list.map((entry) => {
        if (entry.fileId !== fileId) return entry
        const { doneBytes, skippedChunks, uploadedChunks } = progress
        return { ...entry, doneBytes, skippedChunks, uploadedChunks }
      }),
    )
  }

  dispose(): void {
    this.#running?.abort.abort()
    this.#jobs.clear()
    this.list.set([])
  }

  #enqueue(file: File, fileId?: string): void {
    const key = String(this.#nextKey++)
    this.#jobs.set(key, { key, file, ...(fileId ? { fileId } : {}) })
    const entry: Transfer = {
      key,
      name: file.name,
      state: 'waiting',
      doneBytes: 0,
      totalBytes: file.size,
      skippedChunks: 0,
      uploadedChunks: 0,
      ...(fileId ? { fileId } : {}),
    }
    this.list.set((list) => [...list, entry])
  }

  async #run(): Promise<void> {
    if (!this.#running) await this.session.activity.during(() => this.#work())
  }

  async #work(): Promise<void> {
    const { vault } = this.session
    for (;;) {
      const next = this.list.get().find((entry) => entry.state === 'waiting')
      const job = next && this.#jobs.get(next.key)
      if (!job || vault.signal.aborted) break
      const abort = new AbortController()
      this.#running = { key: job.key, abort }
      try {
        await this.#transfer(job, abort.signal)
        this.finishedBytes.set((bytes) => bytes + job.file.size)
        this.#remove(job.key)
        await this.session.refresh()
        await this.session.queries.invalidateQueries({ queryKey: ['vault'] })
      } catch (error) {
        if (vault.signal.aborted) return
        if (!abort.signal.aborted) {
          const reason = error instanceof ObscuraError ? error : new ObscuraError('unexpected')
          const state =
            reason.code === 'offline' || reason.code === 'internal' ? 'paused' : 'failed'
          this.#update(job.key, { state, error: reason })
        }
      } finally {
        this.#running = undefined
      }
    }
  }

  async #transfer(job: Job, signal: AbortSignal): Promise<void> {
    const { vault } = this.session
    const { file, key } = job
    this.#update(key, { state: 'preparing' })
    job.details ??= await describeMedia(file, vault)
    if (!job.fileId) {
      const item = await vault.createImport(
        {
          ...job.details,
          file,
          name: file.name,
          mime: mediaType(file) ?? file.type,
          createdMs: file.lastModified || Date.now(),
        },
        signal,
      )
      job.fileId = item.fileId
      if (signal.aborted) {
        await this.session.discard(item.fileId)
        signal.throwIfAborted()
      }
    }
    this.#update(key, { state: 'uploading', fileId: job.fileId })
    await vault.transfer(job.fileId, job.details, signal)
  }

  #update(key: string, change: Partial<Transfer>): void {
    this.list.set((list) =>
      list.map((entry) => (entry.key === key ? { ...entry, ...change } : entry)),
    )
  }

  #remove(key: string): void {
    this.#jobs.delete(key)
    this.list.set((list) => list.filter((entry) => entry.key !== key))
    if (!this.list.get().length) this.finishedBytes.set(0)
  }
}
