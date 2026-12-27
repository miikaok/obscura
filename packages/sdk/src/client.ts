// The page's view of the vault: typed operations, no keys. Locking terminates
// the worker, settles every open call and invalidates everything handed out.
import type { BenchmarkOptions, BenchmarkReport } from './bench'
import type { Bytes } from './bytes'
import type {
  BackupCheck,
  BackupPlan,
  EngineEvent,
  EnrollmentOffer,
  ExportResult,
  ImportProgress,
  ImportSource,
  Item,
  Library,
  MediaDetails,
  RestoreResult,
  SessionInfo,
  StorageSettings,
  UnlockOffer,
  VaultEngine,
  VaultSource,
  VaultStatus,
} from './engine'
import { ObscuraError } from './errors'
import { keepOutboxDatabase } from './outbox'
import { createPasskey, type NewPasskey, usePasskey } from './passkey'
import {
  type EngineOperation,
  type FromWorker,
  PROGRESS,
  SIGNAL,
  type ToWorker,
  type WorkerOperation,
} from './rpc'
import { startVaultWorker } from './trusted'

export type LockReason = 'manual' | 'background' | 'inactivity'

interface Call {
  resolve(value: unknown): void
  reject(error: ObscuraError): void
  onProgress: ((value: number) => void) | undefined
}

interface CallOptions {
  signal?: AbortSignal | undefined
  onProgress?: ((value: number) => void) | undefined
  transfer?: Transferable[]
}

/** For work that takes a while. Progress goes from 0 to 1. */
interface LongOptions {
  signal: AbortSignal
  onProgress: (share: number) => void
}

type Operations = Pick<VaultEngine, EngineOperation>
type Output<K extends EngineOperation> = Awaited<ReturnType<Operations[K]>>

/** One worker and everything that must die with it. */
class WorkerSession {
  readonly #worker = startVaultWorker()
  readonly #calls = new Map<number, Call>()
  readonly #urls = new Set<string>()
  readonly #ended = new AbortController()
  #nextId = 1

  constructor(onEvent: (event: EngineEvent) => void) {
    this.#worker.onmessage = ({ data }: MessageEvent<FromWorker>) => {
      if (data.type === 'event') return onEvent(data.event)
      const call = this.#calls.get(data.id)
      if (!call) return
      if (data.type === 'progress') return call.onProgress?.(data.value)
      this.#calls.delete(data.id)
      if (data.type === 'result') call.resolve(data.value)
      else call.reject(new ObscuraError(data.error.code, data.error.attempts, data.error.detail))
    }
    this.#worker.onerror = (event) => {
      event.preventDefault()
      this.#settle(new ObscuraError('unexpected', undefined, 'worker'))
    }
  }

  get signal(): AbortSignal {
    return this.#ended.signal
  }

  call(operation: WorkerOperation, args: unknown[], options: CallOptions = {}): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.signal.aborted) return reject(new ObscuraError('locked'))
      if (options.signal?.aborted) return reject(new ObscuraError('cancelled'))
      const id = this.#nextId++
      const cancel = () => this.#post({ type: 'cancel', id })
      const settle = () => options.signal?.removeEventListener('abort', cancel)
      this.#calls.set(id, {
        resolve: (value) => {
          settle()
          resolve(value)
        },
        reject: (error) => {
          settle()
          reject(error)
        },
        onProgress: options.onProgress,
      })
      options.signal?.addEventListener('abort', cancel)
      this.#post({ type: 'call', id, operation, args }, options.transfer)
    })
  }

  serve(token: string, range: string | null, port: MessagePort): void {
    this.#post({ type: 'stream', token, range }, [port])
  }

  createUrl(blob: Blob): string {
    if (this.signal.aborted) throw new ObscuraError('locked')
    const url = URL.createObjectURL(blob)
    this.#urls.add(url)
    return url
  }

  revokeUrl(url: string): void {
    if (this.#urls.delete(url)) URL.revokeObjectURL(url)
  }

  end(): void {
    if (this.signal.aborted) return
    keepOutboxDatabase()
    this.#worker.terminate()
    this.#ended.abort(new ObscuraError('locked'))
    for (const url of this.#urls) URL.revokeObjectURL(url)
    this.#urls.clear()
    this.#settle(new ObscuraError('locked'))
  }

  #post(message: ToWorker, transfer: Transferable[] = []): void {
    this.#worker.postMessage(message, transfer)
  }

  #settle(error: ObscuraError): void {
    for (const call of this.#calls.values()) call.reject(error)
    this.#calls.clear()
  }
}

/** An unlocked vault. Becomes useless, not just hidden, when the vault locks. */
export class Vault {
  constructor(
    private readonly session: WorkerSession,
    readonly info: SessionInfo,
  ) {}

  /** Aborted when the vault locks. */
  get signal(): AbortSignal {
    return this.session.signal
  }

  library = (signal?: AbortSignal): Promise<Library> => this.#call('library', [SIGNAL], { signal })
  status = (signal?: AbortSignal): Promise<VaultStatus> =>
    this.#call('vaultStatus', [SIGNAL], { signal })

  /** Gives this device another access key for the same storage. */
  replaceAccessKey = (accessKeyId: string, secretAccessKey: string): Promise<void> =>
    this.#call('replaceAccessKey', [accessKeyId, secretAccessKey])

  /** Moves a vault that is kept on this device to a storage. */
  connectStorage = (settings: StorageSettings): Promise<void> =>
    this.#call('connectStorage', [settings])

  /** Prepares a backup of what no checked one holds, or of everything. */
  planBackup = (everything: boolean, options: LongOptions): Promise<BackupPlan> =>
    this.#call('planBackup', [everything, SIGNAL, PROGRESS], options)
  /** A file of the backup, if it is small enough for the memory of a phone. */
  readBackupFile = (name: string, signal?: AbortSignal): Promise<Blob> =>
    this.#call('readBackupFile', [name, SIGNAL], { signal })
  /** URL under which the browser can save a file of the backup, once. */
  async openBackupFile(name: string): Promise<string> {
    return `/_media/${await this.#call('openBackupFile', [name])}`
  }
  /** Finds out whether saved files really hold the vault, and remembers it. */
  checkBackup = (files: File[], options: LongOptions): Promise<BackupCheck> =>
    this.#call('checkBackup', [files, SIGNAL, PROGRESS], options)
  /** Adds what the files hold and the vault lacks. */
  restoreBackup = (
    files: File[],
    withDeleted: boolean,
    options: LongOptions,
  ): Promise<RestoreResult> =>
    this.#call('restoreBackup', [files, withDeleted, SIGNAL, PROGRESS], options)

  /** Accepts what the storage lists, after `library` reported a difference. */
  acceptChanges = (): Promise<void> => this.#call('acceptChanges', [])

  /** Notes an import on this device. Nothing is encrypted or sent yet. */
  createImport = (source: ImportSource): Promise<string> => this.#call('createImport', [source])
  /** Encrypts the file into this device's storage. The item can be used after that. */
  seal = (fileId: string, details: MediaDetails, signal?: AbortSignal): Promise<Item> =>
    this.#call('seal', [fileId, details, SIGNAL], { signal })
  /** Moves an encrypted item to the storage. False if it was deleted elsewhere. */
  upload = (fileId: string, signal?: AbortSignal): Promise<boolean> =>
    this.#call('upload', [fileId, SIGNAL], { signal })
  /** Gives up an unfinished import, but never deletes a finished one. */
  cancelImport = (fileId: string): Promise<void> => this.#call('cancelImport', [fileId])
  delete = (fileId: string): Promise<void> => this.#call('deleteFile', [fileId])

  thumbnail = (fileId: string, signal?: AbortSignal): Promise<ArrayBuffer> =>
    this.#call('thumbnail', [fileId, SIGNAL], { signal })
  read = (
    fileId: string,
    options: { signal?: AbortSignal; onProgress?: (bytes: number) => void } = {},
  ): Promise<{ blob: Blob; digest: string }> =>
    this.#call('readFile', [fileId, SIGNAL, PROGRESS], options)
  verify = (fileId: string, signal?: AbortSignal): Promise<string> =>
    this.#call('verifyFile', [fileId, SIGNAL], { signal })
  stats = () => this.#call('stats', [])

  /** URL that only this page's service worker can answer, while unlocked. */
  async openStream(fileId: string, purpose: 'play' | 'export'): Promise<string> {
    return `/_media/${await this.#call('openStream', [fileId, purpose])}`
  }
  closeStream = (url: string): Promise<void> =>
    this.#call('closeStream', [url.slice('/_media/'.length)])

  /** Object URLs made here are revoked on lock. */
  createUrl = (blob: Blob): string => this.session.createUrl(blob)
  revokeUrl = (url: string): void => this.session.revokeUrl(url)

  hashFile = (file: Blob, signal?: AbortSignal): Promise<string> =>
    this.session.call('hashFile', [file, SIGNAL], { signal }) as Promise<string>
  benchmark = (options: BenchmarkOptions = {}, signal?: AbortSignal): Promise<BenchmarkReport> =>
    this.session.call('benchmark', [options, SIGNAL], { signal }) as Promise<BenchmarkReport>

  #call<K extends EngineOperation>(operation: K, args: unknown[], options: CallOptions = {}) {
    return this.session.call(operation, args, options) as Promise<Output<K>>
  }
}

export interface PinEntry {
  /** ASCII digits. Emptied by the call. */
  pin: Bytes
}

export interface ClientEvents {
  onProgress(progress: ImportProgress): void
  onExported(result: ExportResult): void
  onLock(reason: LockReason): void
}

export class ObscuraClient {
  #session: WorkerSession | undefined
  #unlocked = false
  #offer: Promise<UnlockOffer> | undefined

  constructor(private readonly events: ClientEvents) {
    navigator.serviceWorker?.addEventListener('message', ({ data, ports }) => {
      const [port] = ports
      if (data?.type !== 'stream' || !port) return
      if (this.#session && this.#unlocked) {
        this.#session.serve(String(data.token), data.range ?? null, port)
      } else {
        port.postMessage({ type: 'error' })
      }
    })
  }

  #active(): WorkerSession {
    this.#session ??= new WorkerSession((event) => {
      if (event.type === 'import') this.events.onProgress(event)
      else this.events.onExported(event)
    })
    return this.#session
  }

  #call<K extends EngineOperation>(operation: K, args: unknown[], transfer: Transferable[] = []) {
    return this.#active().call(operation, args, { transfer }) as Promise<Output<K>>
  }

  status = (): Promise<{ enrolled: boolean; onDevice: boolean; waiting: number }> =>
    this.#call('status', [])
  /** Deletes a vault on this device that nobody can open any more. */
  eraseLocalVault = (): Promise<void> => this.#call('eraseLocalVault', [])

  /** Without settings, the vault stays on this device. */
  beginCreate = (settings: StorageSettings | null): Promise<EnrollmentOffer> =>
    this.#call('beginCreate', [settings])
  beginRecover = (source: VaultSource, phrase: string): Promise<EnrollmentOffer> =>
    this.#call('beginRecover', [source, phrase])

  /** Starts PIN stretching. Takes ownership of the buffer. */
  submitPin = ({ pin }: PinEntry): Promise<void> => this.#call('stretchPin', [pin], [pin.buffer])

  createPasskey = (offer: EnrollmentOffer): Promise<NewPasskey> => createPasskey(offer)

  /** Second prompt for browsers that evaluate the PRF only during sign-in. */
  async confirmPasskey(offer: EnrollmentOffer, passkey: NewPasskey): Promise<NewPasskey> {
    const { credentialId } = passkey
    return { ...passkey, prf: await usePasskey({ prfSalt: offer.prfSalt, credentialId }) }
  }

  async finishEnrollment({ credentialId, syncable, prf }: NewPasskey): Promise<Vault> {
    if (!prf) throw new ObscuraError('passkey_unsupported', undefined, 'prf')
    const input = { credentialId, syncable, prf }
    return this.#opened(await this.#call('finishEnrollment', [input], [prf.buffer]))
  }

  /** Repeats the last step of `finishEnrollment` after a network failure. */
  async retryEnrollment(): Promise<Vault> {
    return this.#opened(await this.#call('submitEnrollment', []))
  }

  /** Loads the enrollment ahead of time, so the tap can open the prompt at once. */
  prepareUnlock(): Promise<UnlockOffer> {
    if (!this.#offer) {
      const offer = this.#call('beginUnlock', [])
      this.#offer = offer
      offer.catch(() => {
        if (this.#offer === offer) this.#offer = undefined
      })
    }
    return this.#offer
  }

  async unlock({ pin }: PinEntry): Promise<Vault> {
    const offer = this.prepareUnlock()
    this.#offer = undefined
    // Runs while the user looks at the passkey prompt.
    const stretching = this.submitPin({ pin })
    stretching.catch(() => {})
    const prf = await usePasskey(await offer)
    await stretching
    return this.#opened(await this.#call('unlock', [{ prf }], [prf.buffer]))
  }

  #opened(info: SessionInfo): Vault {
    this.#unlocked = true
    return new Vault(this.#active(), info)
  }

  /** Synchronous on purpose: nothing may run between the request and the lock. */
  lock(reason: LockReason): void {
    const session = this.#session
    const wasUnlocked = this.#unlocked
    this.#session = undefined
    this.#unlocked = false
    this.#offer = undefined
    session?.end()
    navigator.serviceWorker?.controller?.postMessage({ type: 'lock' })
    if (wasUnlocked) this.events.onLock(reason)
  }
}
