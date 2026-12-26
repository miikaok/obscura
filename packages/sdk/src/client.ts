// The page's view of the vault: typed operations, no keys. Locking terminates
// the worker, settles every open call and invalidates everything handed out.
import type { BenchmarkOptions, BenchmarkReport } from './bench'
import { type Bytes, fromBase64Url, randomBytes } from './bytes'
import type {
  EngineEvent,
  EnrollmentOffer,
  ExportResult,
  ImportProgress,
  ImportSource,
  Item,
  Library,
  MediaDetails,
  SessionInfo,
  UnlockOffer,
  VaultEngine,
} from './engine'
import { ObscuraError } from './errors'
import { keepOutboxDatabase } from './outbox'
import { createPasskey, type NewPasskey, usePasskey } from './passkey'
import type { VaultResponse } from './protocol'
import {
  type EngineOperation,
  type FromWorker,
  PROGRESS,
  SIGNAL,
  type ToWorker,
  type WorkerOperation,
} from './rpc'
import { startVaultWorker } from './trusted'

export type LockReason = 'manual' | 'background' | 'inactivity' | 'session-ended'

interface Call {
  resolve(value: unknown): void
  reject(error: ObscuraError): void
  onProgress: ((bytes: number) => void) | undefined
}

interface CallOptions {
  signal?: AbortSignal | undefined
  onProgress?: ((bytes: number) => void) | undefined
  transfer?: Transferable[]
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
  token: string | undefined

  constructor(onEvent: (event: EngineEvent) => void) {
    this.#worker.onmessage = ({ data }: MessageEvent<FromWorker>) => {
      if (data.type === 'event') return onEvent(data.event)
      const call = this.#calls.get(data.id)
      if (!call) return
      if (data.type === 'progress') return call.onProgress?.(data.bytes)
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
    this.token = undefined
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
    readonly info: Omit<SessionInfo, 'token'>,
  ) {}

  /** Aborted when the vault locks. */
  get signal(): AbortSignal {
    return this.session.signal
  }

  library = (signal?: AbortSignal): Promise<Library> => this.#call('library', [SIGNAL], { signal })
  status = (signal?: AbortSignal): Promise<VaultResponse> =>
    this.#call('vaultStatus', [SIGNAL], { signal })

  /** Accepts what the server lists, after `library` reported a difference. */
  acceptChanges = (): Promise<void> => this.#call('acceptChanges', [])

  /** Notes an import on this device. Nothing is encrypted or sent yet. */
  createImport = (source: ImportSource): Promise<string> => this.#call('createImport', [source])
  /** Encrypts the file into this device's storage. The item can be used after that. */
  seal = (fileId: string, details: MediaDetails, signal?: AbortSignal): Promise<Item> =>
    this.#call('seal', [fileId, details, SIGNAL], { signal })
  /** Moves an encrypted item to the server. False if it was deleted elsewhere. */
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
  #offeredAt = 0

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
      else if (event.type === 'export') this.events.onExported(event)
      else this.lock('session-ended')
    })
    return this.#session
  }

  #call<K extends EngineOperation>(operation: K, args: unknown[], transfer: Transferable[] = []) {
    return this.#active().call(operation, args, { transfer }) as Promise<Output<K>>
  }

  status = (): Promise<{ enrolled: boolean }> => this.#call('status', [])
  forgetDevice = (): Promise<void> => this.#call('forgetDevice', [])

  beginCreate = (setupCode: string): Promise<EnrollmentOffer> =>
    this.#call('beginCreate', [setupCode])
  beginRecover = (phrase: string): Promise<EnrollmentOffer> => this.#call('beginRecover', [phrase])

  /** Starts PIN stretching. Takes ownership of the buffer. */
  submitPin = ({ pin }: PinEntry): Promise<void> => this.#call('stretchPin', [pin], [pin.buffer])

  createPasskey = (offer: EnrollmentOffer): Promise<NewPasskey> => createPasskey(offer)

  /** Second prompt for browsers that evaluate the PRF only during sign-in. */
  async confirmPasskey(offer: EnrollmentOffer, passkey: NewPasskey): Promise<NewPasskey> {
    const { prf } = await usePasskey({
      challenge: randomBytes(32),
      prfSalt: offer.prfSalt,
      credentialId: fromBase64Url(passkey.registration.id),
    })
    return { ...passkey, prf }
  }

  async finishEnrollment(passkey: NewPasskey, revokeOthers: boolean): Promise<Vault> {
    const { registration, prf } = passkey
    if (!prf) throw new ObscuraError('passkey_unsupported', undefined, 'prf')
    const input = { registration, prf, revokeOthers }
    return this.#opened(await this.#call('finishEnrollment', [input], [prf.buffer]))
  }

  /** Repeats the last step of `finishEnrollment` after a network failure. */
  async retryEnrollment(): Promise<Vault> {
    return this.#opened(await this.#call('submitEnrollment', []))
  }

  /** Fetches a challenge ahead of time, so the tap can open the prompt at once. */
  prepareUnlock(): Promise<UnlockOffer> {
    const stale = Date.now() - this.#offeredAt > 4 * 60_000
    if (!this.#offer || stale) {
      this.#offeredAt = Date.now()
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
    const { assertion, prf } = await usePasskey(await offer)
    await stretching
    return this.#opened(await this.#call('unlock', [{ assertion, prf }], [prf.buffer]))
  }

  #opened({ token, ...info }: SessionInfo): Vault {
    const session = this.#active()
    session.token = token
    this.#unlocked = true
    return new Vault(session, info)
  }

  /** Synchronous on purpose: nothing may run between the request and the lock. */
  lock(reason: LockReason): void {
    const session = this.#session
    const wasUnlocked = this.#unlocked
    const token = session?.token
    this.#session = undefined
    this.#unlocked = false
    this.#offer = undefined
    session?.end()
    navigator.serviceWorker?.controller?.postMessage({ type: 'lock' })
    if (token) {
      // The worker is gone, so the page revokes the server session itself.
      fetch('/api/session', {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token}` },
        cache: 'no-store',
        credentials: 'omit',
        keepalive: true,
      }).catch(() => {})
    }
    if (wasUnlocked) this.events.onLock(reason)
  }
}
