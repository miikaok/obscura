// Imports in two steps. Everything chosen is encrypted onto this device first. In
// a vault that is kept on the device only, that is all.
// After that uploads run on their own: they need neither the original nor the
// user, and go on after a lock, a crash or a lost connection.
import { type ImportProgress, type Item, type MediaDetails, ObscuraError } from '@obscura/sdk'
import { Store } from '../lib/store'
import { describeMedia, mediaType } from '../media/describe'
import type { VaultSession } from './vault-session'

type Step = 'sealing' | 'uploading'

export interface Transfer {
  key: string
  name: string
  step: Step
  /** `paused`: goes on by itself, as soon as the storage can be reached. */
  state: 'waiting' | 'running' | 'paused' | 'failed'
  bytes: number
  sealedBytes: number
  uploadedBytes: number
  skippedChunks: number
  uploadedChunks: number
  sealMs: number
  uploadMs: number
  error?: ObscuraError
  /** Known once the import has been noted on this device. */
  fileId?: string
}

interface Job {
  key: string
  file: File
  /** An unfinished import that this one replaces. */
  replaces?: string
  details?: MediaDetails
}

const RETRY_MS = 60_000

export class TransferQueue {
  readonly list = new Store<readonly Transfer[]>([])
  /** Bytes of imports that have left the list since it was last empty. */
  readonly finishedBytes = new Store(0)
  /** The latest import of each name that ended in this session. */
  readonly finished = new Map<string, Transfer>()
  /** Originals, for as long as they are not encrypted. */
  readonly #jobs = new Map<string, Job>()
  readonly #running = new Map<Step, { key: string; abort: AbortController }>()
  readonly #active = new Set<Step>()
  readonly #ended = new AbortController()
  #nextKey = 1
  #retry: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly session: VaultSession) {
    addEventListener('online', () => this.#unpause(), { signal: this.#ended.signal })
  }

  /** Files that are not photos or videos are returned instead of queued. */
  add(files: Iterable<File>): File[] {
    const refused: File[] = []
    for (const file of files) {
      if (mediaType(file)) this.#enqueue(file)
      else refused.push(file)
    }
    this.session.keep()
    void this.#work('sealing')
    return refused
  }

  /** Starts an unfinished import over. The old one goes once this one is noted. */
  replace(fileId: string, file: File): void {
    this.#enqueue(file, fileId)
    void this.#work('sealing')
  }

  /** Uploads what this device has encrypted, in this or an earlier session. */
  continueWith(items: Item[]): void {
    const known = new Set(this.list.get().map(({ fileId }) => fileId))
    for (const { fileId, name, size } of items) {
      if (!known.has(fileId)) this.#insert({ name, fileId, step: 'uploading', bytes: size })
    }
    void this.#work('uploading')
  }

  retry(key: string): void {
    const step = this.#get(key)?.step
    this.#update(key, { state: 'waiting', error: undefined })
    if (step) void this.#work(step)
  }

  /** After a restore, which may have repaired what could not be uploaded. */
  retryDamaged(): void {
    for (const { key, error } of this.list.get()) {
      if (error?.code === 'local_copy_damaged') this.retry(key)
    }
  }

  /** Gives up an import that is not encrypted yet. */
  async cancel(key: string): Promise<void> {
    const entry = this.#get(key)
    if (entry?.step !== 'sealing') return
    this.#remove(key)
    if (this.#running.get('sealing')?.key === key) this.#running.get('sealing')?.abort.abort()
    if (entry.fileId) await this.session.discard(entry.fileId)
  }

  /** Called when an item was deleted, which ends its upload. */
  forget(fileId: string): void {
    const entry = this.list.get().find((candidate) => candidate.fileId === fileId)
    if (entry) this.#remove(entry.key)
    // It may have been the one that the others were waiting behind.
    void this.#work('uploading')
  }

  progress({ fileId, phase, doneBytes, totalBytes, ...chunks }: ImportProgress): void {
    this.list.set((list) =>
      list.map((entry) => {
        if (entry.fileId !== fileId) return entry
        const bytes = totalBytes ? (doneBytes / totalBytes) * entry.bytes : 0
        return {
          ...entry,
          ...chunks,
          ...(phase === 'sealing' ? { sealedBytes: bytes } : { uploadedBytes: bytes }),
        }
      }),
    )
  }

  dispose(): void {
    this.#ended.abort()
    clearTimeout(this.#retry)
    for (const { abort } of this.#running.values()) abort.abort()
    this.#jobs.clear()
    this.finished.clear()
    this.list.set([])
  }

  #enqueue(file: File, replaces?: string): void {
    const key = this.#insert({ name: file.name, step: 'sealing', bytes: file.size })
    this.#jobs.set(key, { key, file, ...(replaces ? { replaces } : {}) })
  }

  #insert(entry: Pick<Transfer, 'name' | 'step' | 'bytes' | 'fileId'>): string {
    const key = String(this.#nextKey++)
    const start = {
      state: 'waiting',
      uploadedBytes: 0,
      skippedChunks: 0,
      uploadedChunks: 0,
    } as const
    const sealedBytes = entry.step === 'uploading' ? entry.bytes : 0
    const transfer: Transfer = { ...start, ...entry, key, sealedBytes, sealMs: 0, uploadMs: 0 }
    this.list.set((list) => [...list, transfer])
    return key
  }

  /** Works off one step until nothing is left. Uploads let encryption go first. */
  async #work(step: Step): Promise<void> {
    if (this.#active.has(step)) return
    this.#active.add(step)
    await this.session.activity.during(async () => {
      for (;;) {
        if (step === 'sealing') await this.#noteAll()
        const next = this.#next(step)
        if (!next) {
          this.#active.delete(step)
          break
        }
        const proceed = await this.#attempt(next, step)
        if (!proceed) {
          this.#active.delete(step)
          break
        }
      }
    })
    if (step === 'sealing' && !this.#ended.signal.aborted) void this.#work('uploading')
  }

  #next(step: Step): Transfer | undefined {
    if (this.#ended.signal.aborted) return undefined
    const waiting = this.list.get().filter((entry) => entry.state === 'waiting')
    if (step === 'uploading' && waiting.some((entry) => entry.step === 'sealing')) return undefined
    return waiting.find((entry) => entry.step === step)
  }

  /** Writes down what was chosen, so that a lock in between can name the rest. */
  async #noteAll(): Promise<void> {
    for (;;) {
      const entry = this.list
        .get()
        .find((candidate) => this.#jobs.has(candidate.key) && !candidate.fileId && !candidate.error)
      const job = entry && this.#jobs.get(entry.key)
      if (!job || this.#ended.signal.aborted) return
      const { file, key, replaces } = job
      try {
        const fileId = await this.session.vault.createImport({
          file,
          name: file.name,
          mime: mediaType(file) ?? file.type,
          createdMs: file.lastModified || Date.now(),
        })
        // Cancelled while it was being noted.
        if (!this.#get(key)) await this.session.discard(fileId)
        this.#update(key, { fileId })
        if (replaces) await this.session.discard(replaces)
      } catch (error) {
        this.#update(key, { state: 'failed', error: asError(error) })
      }
    }
  }

  /** Returns false when the storage is out of reach and trying more is no use. */
  async #attempt({ key, fileId }: Transfer, step: Step): Promise<boolean> {
    const abort = new AbortController()
    this.#running.set(step, { key, abort })
    this.#update(key, { state: 'running', error: undefined })
    try {
      if (!fileId) throw new ObscuraError('unexpected')
      if (step === 'sealing') await this.#seal(key, fileId, abort.signal)
      else await this.#upload(key, fileId, abort.signal)
      return true
    } catch (error) {
      if (this.#ended.signal.aborted) return false
      const reason = asError(error)
      if (abort.signal.aborted || !this.#get(key)) return true
      const unreachable = reason.code === 'offline' || reason.code === 'internal'
      this.#update(key, { state: unreachable ? 'paused' : 'failed', error: reason })
      if (unreachable) {
        clearTimeout(this.#retry)
        this.#retry = setTimeout(() => this.#unpause(), RETRY_MS)
      }
      return !unreachable
    } finally {
      this.#running.delete(step)
    }
  }

  async #seal(key: string, fileId: string, signal: AbortSignal): Promise<void> {
    const job = this.#jobs.get(key)
    if (!job) return
    const { vault } = this.session
    job.details ??= await describeMedia(job.file, vault)
    signal.throwIfAborted()
    const startedAt = performance.now()
    const item = await vault.seal(fileId, job.details, signal)
    // Cancelled at the last moment. `cancel` removes what was encrypted.
    if (!this.#get(key)) return
    this.#jobs.delete(key)
    this.session.addItem(item)
    const sealMs = performance.now() - startedAt
    this.#update(key, { step: 'uploading', state: 'waiting', sealedBytes: item.size, sealMs })
    if (!item.onlyHere) this.#finish(key, 0)
  }

  async #upload(key: string, fileId: string, signal: AbortSignal): Promise<void> {
    const startedAt = performance.now()
    const stored = await this.session.vault.upload(fileId, signal)
    this.#finish(key, performance.now() - startedAt)
    if (stored) this.session.markStored(fileId)
    else this.session.dropItem(fileId)
  }

  #finish(key: string, uploadMs: number): void {
    const entry = this.#get(key)
    if (entry) {
      this.finished.set(entry.name, { ...entry, uploadMs })
      this.finishedBytes.set((bytes) => bytes + entry.bytes)
    }
    this.#remove(key)
    void this.session.queries.invalidateQueries({ queryKey: ['vault'] })
  }

  #unpause(): void {
    for (const entry of this.list.get()) if (entry.state === 'paused') this.retry(entry.key)
    void this.#work('uploading')
  }

  #get(key: string): Transfer | undefined {
    return this.list.get().find((entry) => entry.key === key)
  }

  #update(key: string, change: { [K in keyof Transfer]?: Transfer[K] | undefined }): void {
    this.list.set((list) =>
      list.map((entry) => (entry.key === key ? ({ ...entry, ...change } as Transfer) : entry)),
    )
  }

  #remove(key: string): void {
    this.#jobs.delete(key)
    this.list.set((list) => list.filter((entry) => entry.key !== key))
    if (!this.list.get().length) this.finishedBytes.set(0)
  }
}

const asError = (error: unknown) =>
  error instanceof ObscuraError ? error : new ObscuraError('unexpected')
