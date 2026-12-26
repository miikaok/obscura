// The vault itself. Lives in a dedicated worker that is terminated on lock, so
// everything held here disappears with it.
import { generateMnemonic, mnemonicToEntropy, validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { ApiClient, type Fetch } from './api'
import { type Bytes, fromBase64Url, randomBytes, toBase64Url, wipe } from './bytes'
import { core, FileContext, ItemRecord, Kind, Manifest } from './core'
import { asObscuraError, ObscuraError } from './errors'
import {
  bindPin,
  createDeviceKey,
  createFileKey,
  deriveRecoveryKeys,
  deriveVaultKeys,
  deviceWrapKey,
  type FileKeys,
  importSecret,
  OVERHEAD,
  openFileKey,
  openFileObject,
  openRecord,
  sealFileObject,
  sealRecord,
  sha256,
  unwrapVaultKeyForDevice,
  unwrapVaultKeyForRecovery,
  type VaultKeys,
  wrapVaultKeyForDevice,
  wrapVaultKeyForRecovery,
} from './keys'
import { type ExportOutcome, Gauge, type MediaStream, OpenFile, serveStream } from './media'
import { type MemoryStore, type Remembered, VaultMemory } from './memory'
import type { Outbox, OutboxEntry, SealedPart } from './outbox'
import { sealChunk } from './pipeline'
import type {
  AssertionPayload,
  EnrollFinishRequest,
  PartName,
  RegistrationPayload,
  VaultResponse,
} from './protocol'
import { THUMBNAIL_MAX_BYTES } from './protocol'
import type { Enrollment, EnrollmentStore, KdfParams } from './store'
import { type UploadProgress, upload } from './uploader'

const OPEN_FILES = 3
const FILE_VERSION = 1
const PENDING_REVISION = 0
const PUBLISHED_REVISION = 1
/** An empty record with this revision proves that the owner deleted the item. */
const DELETED_REVISION = 2
const RECOVERY_BITS = 256
const KDF: KdfParams = { memoryKib: 64 * 1024, passes: 3, lanes: 1 }

export interface Item {
  id: string
  fileId: string
  parent: string | null
  name: string
  mime: string
  size: number
  width: number
  height: number
  durationMs: number
  createdMs: number
  hasThumbnail: boolean
  /** Encrypted, but so far only on this device. */
  onlyHere: boolean
}

/** An import whose encryption never finished, or that belongs to another device. */
export interface UnfinishedImport {
  fileId: string
  name: string
  size: number
  /** `here`: the original has to be chosen again. */
  place: 'here' | 'elsewhere'
}

export interface Library {
  items: Item[]
  unfinished: UnfinishedImport[]
  /** Records that failed authentication. Never silently hidden. */
  damaged: number
  /** Items this device knows of, which the server left out without proof. */
  missing: Remembered[]
  /** Deleted items that the server lists again. */
  returned: Remembered[]
}

export interface MediaDetails {
  width: number
  height: number
  durationMs: number
  thumbnail?: ArrayBuffer
}

export interface ImportSource {
  file: Blob
  name: string
  mime: string
  createdMs: number
}

export interface ImportProgress extends UploadProgress {
  type: 'import'
  fileId: string
  phase: 'sealing' | 'uploading'
}

/** How a streamed export ended. Only `done` means that every byte was verified. */
export interface ExportResult {
  type: 'export'
  fileId: string
  /** Tells apart several exports of the same file. */
  token: string
  outcome: ExportOutcome
}

export type EngineEvent = ImportProgress | ExportResult | { type: 'session-ended' }

export interface PasskeyOffer {
  challenge: Bytes
  prfSalt: Bytes
}
export interface EnrollmentOffer extends PasskeyOffer {
  /** Only when creating a vault. */
  recoveryPhrase?: string
}
export interface UnlockOffer extends PasskeyOffer {
  credentialId: Bytes
}

export interface SessionInfo {
  credentialSyncable: boolean
  /** Wrong PINs since the last unlock on this device, as the server counts them. */
  failuresBefore: number
  token: string
}

export interface Environment {
  fetch: Fetch
  store: EnrollmentStore
  memory: MemoryStore
  outbox: Outbox
  stretchPin(pin: Bytes, salt: Bytes, params: KdfParams): Promise<Bytes>
  delay?: (ms: number, signal?: AbortSignal) => Promise<void>
  chunkSize?: number
}

/** Enrollment in progress. Holds the raw vault key until it has been wrapped. */
interface Draft {
  ceremonyId: string
  vaultId: Bytes
  enrollmentId: Bytes
  vaultKey: Bytes
  salt: Bytes
  prfSalt: Bytes
  recovery?: { id: string; verifier: string; key: string }
  request?: EnrollFinishRequest
  /** A response was lost, so the server may have accepted the request. */
  uncertain?: boolean
  /** Stored in this browser until the server has confirmed it. */
  enrollment?: Enrollment
}

interface SignIn {
  ceremonyId: string
  challenge: Bytes
  enrollment: Enrollment
}

interface StoredFile {
  item: Item
  wrappedKey: Uint8Array
  context: FileContext
}

export class VaultEngine {
  readonly #api: ApiClient
  readonly #gauge = new Gauge()
  readonly #files = new Map<string, StoredFile>()
  /** Originals of imports that this session has not encrypted yet. */
  readonly #sources = new Map<string, ImportSource>()
  /** Imports whose encrypted parts are, or will be, on this device. */
  readonly #local = new Map<string, OutboxEntry>()
  readonly #open = new Map<string, Promise<OpenFile>>()
  readonly #streams = new Map<string, MediaStream>()
  #draft: Draft | undefined
  #signIn: Promise<SignIn> | undefined
  #pinKey: Promise<Bytes> | undefined
  #keys: VaultKeys | undefined
  #memory: Promise<VaultMemory> | undefined
  /** Imports that are being encrypted or uploaded right now. */
  readonly #work = new Map<string, { abort: AbortController; done: Promise<unknown> }>()
  /** What the last look at the library could not explain. */
  #unexplained: string[] = []

  constructor(
    private readonly env: Environment,
    private readonly emit: (event: EngineEvent) => void,
  ) {
    this.#api = new ApiClient(
      env.fetch,
      () => {
        if (this.#keys) this.emit({ type: 'session-ended' })
      },
      env.delay,
    )
  }

  // ── Enrollment and unlock ──────────────────────────────────────────────────

  async status(): Promise<{ enrolled: boolean }> {
    return { enrolled: (await this.env.store.load()) !== undefined }
  }

  async beginCreate(setupCode: string): Promise<EnrollmentOffer> {
    const begin = await this.#api.beginEnrollment({ kind: 'create', setupCode })
    const vaultId = randomBytes(16)
    const vaultKey = randomBytes(32)
    const recoveryPhrase = generateMnemonic(wordlist, RECOVERY_BITS)
    const secret = Uint8Array.from(mnemonicToEntropy(recoveryPhrase, wordlist))
    const recovery = await deriveRecoveryKeys(secret)
    wipe(secret)
    this.#dropSecrets()
    this.#draft = {
      ...this.#newDraft(begin.ceremonyId, vaultId, vaultKey),
      recovery: {
        id: toBase64Url(recovery.id),
        verifier: toBase64Url(await sha256(recovery.proof)),
        key: toBase64Url(await wrapVaultKeyForRecovery(recovery, vaultId, vaultKey)),
      },
    }
    return {
      challenge: fromBase64Url(begin.challenge),
      prfSalt: this.#draft.prfSalt,
      recoveryPhrase,
    }
  }

  async beginRecover(phrase: string): Promise<EnrollmentOffer> {
    const normalized = phrase.trim().toLowerCase().split(/\s+/).join(' ')
    if (!validateMnemonic(normalized, wordlist) || normalized.split(' ').length !== 24) {
      throw new ObscuraError('invalid_recovery_phrase')
    }
    const secret = Uint8Array.from(mnemonicToEntropy(normalized, wordlist))
    const recovery = await deriveRecoveryKeys(secret)
    wipe(secret)
    const begin = await this.#api.beginEnrollment({
      kind: 'recover',
      recoveryId: toBase64Url(recovery.id),
      recoveryProof: toBase64Url(recovery.proof),
    })
    if (!begin.vault) throw new ObscuraError('unexpected')
    const vaultId = fromBase64Url(begin.vault.id)
    const wrapped = fromBase64Url(begin.vault.recoveryKey)
    const vaultKey = await unwrapVaultKeyForRecovery(recovery, vaultId, wrapped)
    this.#dropSecrets()
    this.#draft = this.#newDraft(begin.ceremonyId, vaultId, vaultKey)
    return { challenge: fromBase64Url(begin.challenge), prfSalt: this.#draft.prfSalt }
  }

  #newDraft(ceremonyId: string, vaultId: Bytes, vaultKey: Bytes): Draft {
    return {
      ceremonyId,
      vaultId,
      vaultKey,
      enrollmentId: randomBytes(16),
      salt: randomBytes(32),
      prfSalt: randomBytes(32),
    }
  }

  /** An abandoned setup or recovery must not lend its salt to the next PIN. */
  #dropSecrets(): void {
    if (this.#draft) wipe(this.#draft.vaultKey)
    this.#draft = undefined
    this.#dropPinKey()
  }

  #dropPinKey(): void {
    this.#pinKey?.then(wipe, () => {})
    this.#pinKey = undefined
  }

  /** Starts Argon2id early, so that it runs while the passkey prompt is open. */
  async stretchPin(pin: Bytes): Promise<void> {
    // The sign-in decides which enrollment counts, and so which salt.
    const enrollment = this.#draft ? undefined : (await this.#signIn)?.enrollment
    const salt = this.#draft?.salt ?? enrollment?.salt
    if (!salt) throw new ObscuraError('not_enrolled')
    this.#dropPinKey()
    this.#pinKey = this.env.stretchPin(pin, salt, enrollment?.kdf ?? KDF)
    this.#pinKey.catch(() => {})
  }

  async #takePinKey(): Promise<Bytes> {
    const pending = this.#pinKey
    this.#pinKey = undefined
    if (!pending) throw new ObscuraError('unexpected')
    return pending
  }

  async finishEnrollment(input: {
    registration: RegistrationPayload
    prf: Bytes
    revokeOthers: boolean
  }): Promise<SessionInfo> {
    const draft = this.#draft
    if (!draft) throw new ObscuraError('unexpected')
    const { vaultId, enrollmentId, salt, prfSalt, vaultKey } = draft
    const share = randomBytes(32)
    const secrets = [share, input.prf]
    try {
      const pinKey = await this.#takePinKey()
      secrets.push(pinKey)
      const deviceKey = await createDeviceKey()
      const factors = { pinKey, deviceKey, enrollmentId, salt, prf: input.prf }
      const { boundPin, proof } = await bindPin(factors)
      secrets.push(boundPin, proof)
      const wrapKey = await deviceWrapKey(boundPin, input.prf, share, salt)
      draft.enrollment = {
        schema: 2,
        vaultId,
        enrollmentId,
        credentialId: fromBase64Url(input.registration.id),
        salt,
        prfSalt,
        deviceKey,
        wrappedVaultKey: await wrapVaultKeyForDevice(wrapKey, vaultId, enrollmentId, vaultKey),
        kdf: KDF,
      }
      draft.request = {
        ceremonyId: draft.ceremonyId,
        registration: input.registration,
        enrollment: {
          id: toBase64Url(enrollmentId),
          pinVerifier: toBase64Url(await sha256(proof)),
          share: toBase64Url(share),
        },
        ...(draft.recovery
          ? {
              vault: {
                id: toBase64Url(vaultId),
                recoveryId: draft.recovery.id,
                recoveryVerifier: draft.recovery.verifier,
                recoveryKey: draft.recovery.key,
              },
            }
          : { revokeOthers: input.revokeOthers }),
      }
    } finally {
      wipe(...secrets)
    }
    // Saved first: if the answer gets lost, the server may already know this
    // device. The previous enrollment stays with it until that is certain.
    const previous = await this.env.store.load()
    await this.env.store.save({ ...draft.enrollment, unconfirmed: { previous } })
    return this.submitEnrollment()
  }

  /** Sends the finished enrollment. Safe to repeat after a network failure. */
  async submitEnrollment(): Promise<SessionInfo> {
    const draft = this.#draft
    if (!draft?.request || !draft.enrollment) throw new ObscuraError('unexpected')
    let session: Awaited<ReturnType<ApiClient['finishEnrollment']>>
    try {
      session = await this.#api.finishEnrollment(draft.request)
    } catch (error) {
      const { code } = asObscuraError(error)
      if (code === 'offline' || code === 'internal') draft.uncertain = true
      // After an uncertain attempt the next sign-in finds out.
      else if (!draft.uncertain) await this.#revertEnrollment(await this.env.store.load())
      throw error
    }
    await this.env.store.save(draft.enrollment)
    this.#keys = await deriveVaultKeys(await importSecret(draft.vaultKey), draft.vaultId)
    this.#dropSecrets()
    const { credentialSyncable, token } = session
    return { credentialSyncable, failuresBefore: 0, token }
  }

  /** Goes back to what this browser had before an enrollment that failed. */
  async #revertEnrollment(failed: Enrollment | undefined): Promise<Enrollment | undefined> {
    if (!failed?.unconfirmed) return failed
    const { previous } = failed.unconfirmed
    await (previous ? this.env.store.save(previous) : this.env.store.clear())
    return previous
  }

  async beginUnlock(): Promise<UnlockOffer> {
    this.#dropSecrets()
    // Assigned before anything is awaited, so that `stretchPin` can wait for it.
    const signIn = this.#beginSignIn()
    signIn.catch(() => {})
    this.#signIn = signIn
    const { challenge, enrollment } = await signIn
    return { challenge, prfSalt: enrollment.prfSalt, credentialId: enrollment.credentialId }
  }

  async #beginSignIn(): Promise<SignIn> {
    let enrollment = await this.env.store.load()
    while (enrollment) {
      try {
        const begin = await this.#api.beginSession(toBase64Url(enrollment.enrollmentId))
        if (enrollment.unconfirmed) {
          const { unconfirmed: _, ...confirmed } = enrollment
          enrollment = confirmed
          await this.env.store.save(confirmed)
        }
        const { ceremonyId } = begin
        return { ceremonyId, challenge: fromBase64Url(begin.challenge), enrollment }
      } catch (error) {
        const unknown = asObscuraError(error).code === 'unknown_enrollment'
        if (!enrollment.unconfirmed || !unknown) throw error
        enrollment = await this.#revertEnrollment(enrollment)
      }
    }
    throw new ObscuraError('not_enrolled')
  }

  /**
   * Account authentication (the passkey assertion) and vault unlock (the PIN)
   * are separate requests. The first yields a session that can only submit PIN
   * attempts; the second yields one of the factors that unwrap the vault key.
   */
  async unlock(input: { assertion: AssertionPayload; prf: Bytes }): Promise<SessionInfo> {
    const { prf } = input
    const secrets = [prf]
    try {
      const signIn = await this.#signIn
      this.#signIn = undefined
      if (!signIn) throw new ObscuraError('ceremony_expired')
      const { vaultId, enrollmentId, salt, deviceKey, wrappedVaultKey } = signIn.enrollment
      const session = await this.#api.finishSession(signIn.ceremonyId, input.assertion)
      const pinKey = await this.#takePinKey()
      secrets.push(pinKey)
      const { boundPin, proof } = await bindPin({ pinKey, deviceKey, enrollmentId, salt, prf })
      secrets.push(boundPin, proof)
      const answer = await this.#api.unlock(toBase64Url(proof))
      const share = fromBase64Url(answer.share)
      secrets.push(share)
      const wrapKey = await deviceWrapKey(boundPin, prf, share, salt)
      const vaultKey = await unwrapVaultKeyForDevice(
        wrapKey,
        vaultId,
        enrollmentId,
        wrappedVaultKey,
      )
      this.#keys = await deriveVaultKeys(vaultKey, vaultId)
      const { credentialSyncable, token } = session
      return { credentialSyncable, failuresBefore: answer.failuresBefore, token }
    } finally {
      wipe(...secrets)
      this.#dropPinKey()
    }
  }

  /** Forgets this device's enrollment, for example after it was revoked. */
  forgetDevice = (): Promise<void> => this.env.store.clear()

  // ── Library ────────────────────────────────────────────────────────────────

  get #vault(): VaultKeys {
    if (!this.#keys) throw new ObscuraError('locked')
    return this.#keys
  }

  vaultStatus = (signal?: AbortSignal): Promise<VaultResponse> => this.#api.vault(signal)

  /** Read once per unlock. Every later change goes through this one copy. */
  #remember(): Promise<VaultMemory> {
    this.#memory ??= VaultMemory.open(this.#vault, this.env.memory).catch((error) => {
      this.#memory = undefined
      throw error
    })
    return this.#memory
  }

  /** The state of a record, or `invalid` if this vault did not write it. */
  async #openRecord(
    id: string,
    revision: number,
    body: string,
  ): Promise<StoredFile | 'deleted' | 'invalid'> {
    try {
      const plain = await openRecord(this.#vault, fromBase64Url(id), revision, fromBase64Url(body))
      if (revision === PUBLISHED_REVISION) return readRecord(id, plain)
      if (revision === DELETED_REVISION && plain.length === 0) return 'deleted'
    } catch {}
    return 'invalid'
  }

  async #openDraft(recordId: string, draft: string): Promise<StoredFile | undefined> {
    try {
      const id = fromBase64Url(recordId)
      const plain = await openRecord(this.#vault, id, PENDING_REVISION, fromBase64Url(draft))
      return readRecord(recordId, plain)
    } catch {
      return undefined
    }
  }

  /** Finds what this device has encrypted, also in an earlier session or tab. */
  async #loadLocal(): Promise<number> {
    let damaged = 0
    const vaultId = toBase64Url(this.#vault.vaultId)
    for (const entry of await this.env.outbox.entries()) {
      const { fileId, recordId, sealed, draft } = entry
      if (entry.vaultId !== vaultId || this.#local.has(fileId)) continue
      const file = sealed
        ? await this.#openRecord(recordId, PUBLISHED_REVISION, sealed.record)
        : await this.#openDraft(recordId, draft)
      if (typeof file !== 'object') {
        damaged++
        continue
      }
      this.#local.set(fileId, entry)
      this.#files.set(fileId, file)
    }
    return damaged
  }

  async library(signal?: AbortSignal): Promise<Library> {
    const memory = await this.#remember()
    // Both before the request: an import or deletion that ends while the answer
    // is on its way must not look like a trick of the server.
    const known = memory.snapshot()
    let damaged = await this.#loadLocal()
    const localBefore = new Set(this.#local.keys())
    const [records, uploads] = await Promise.all([
      this.#api.records(signal),
      this.#api.uploads(signal),
    ])

    const items = new Map<string, Item>()
    const returned: Remembered[] = []
    const stored: string[] = []
    const explained = new Set<string>()
    const opened = await Promise.all(
      records.map(async ({ id, revision, body }) => ({
        id,
        state: await this.#openRecord(id, revision, body),
      })),
    )
    for (const { id, state } of opened) {
      if (state === 'invalid') {
        if (!known.live.has(id)) damaged++
        continue
      }
      explained.add(id)
      if (state === 'deleted') {
        memory.addDeleted(id)
      } else if (known.deleted.has(id)) {
        returned.push({ id, name: state.item.name, createdMs: state.item.createdMs })
      } else if (!memory.isDeleted(id)) {
        memory.addLive(state.item)
        this.#files.set(state.item.fileId, state)
        items.set(state.item.fileId, state.item)
        stored.push(state.item.fileId)
      }
    }
    const missing = [...known.live.values()].filter(({ id }) => !explained.has(id))
    this.#unexplained = [...missing, ...returned].map(({ id }) => id)
    await memory.save()
    // Published, but this device was locked before it could tidy up.
    for (const fileId of stored) {
      if (!this.#local.get(fileId)?.sealed || this.#work.has(fileId)) continue
      await this.env.outbox.remove(fileId)
      this.#local.delete(fileId)
    }

    const unfinished: UnfinishedImport[] = []
    for (const fileId of new Set([...localBefore, ...this.#local.keys()])) {
      const item = this.#files.get(fileId)?.item
      if (!item || items.has(fileId)) continue
      const entry = this.#local.get(fileId)
      if (entry && !entry.sealed) unfinished.push(describeUnfinished(item, 'here'))
      else items.set(fileId, { ...item, onlyHere: entry !== undefined })
    }
    for (const { id, recordId, record } of uploads) {
      if (items.has(id) || this.#local.has(id)) continue
      const file = await this.#openDraft(recordId, record)
      if (file) unfinished.push(describeUnfinished(file.item, 'elsewhere'))
      else damaged++
    }
    return { items: [...items.values()], unfinished, damaged, missing, returned }
  }

  /** The user accepts what the server lists as the state of the vault. */
  async acceptChanges(): Promise<void> {
    const memory = await this.#remember()
    memory.forget(this.#unexplained)
    this.#unexplained = []
    await memory.save()
  }

  #file(fileId: string): StoredFile {
    const file = this.#files.get(fileId)
    if (!file) throw new ObscuraError('not_found')
    return file
  }

  /** Runs one step of an import so that `#stop` can end it. */
  async #during<T>(
    fileId: string,
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.#work.has(fileId)) throw new ObscuraError('unexpected', undefined, 'busy')
    const abort = new AbortController()
    const active = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal
    const done = run(active)
      .catch((error) => {
        throw asObscuraError(active.aborted ? active.reason : error)
      })
      .finally(() => this.#work.delete(fileId))
    this.#work.set(fileId, { abort, done })
    return done
  }

  async #stop(fileId: string): Promise<void> {
    const work = this.#work.get(fileId)
    work?.abort.abort()
    await work?.done.catch(() => {})
  }

  async deleteFile(fileId: string): Promise<void> {
    await this.#stop(fileId)
    const { id } = this.#file(fileId).item
    const entry = this.#local.get(fileId)
    if (!entry) {
      await this.#deleteStored(fileId, id)
    } else {
      // Its upload may have ended just now, with the answer lost.
      if (entry.announced && !(await this.#cancelUpload(fileId))) {
        await this.#deleteStored(fileId, id).catch(ignoreNotFound)
      }
      await this.env.outbox.remove(fileId)
    }
    const memory = await this.#remember()
    memory.addDeleted(id)
    await memory.save()
    this.#forgetFile(fileId)
  }

  async #deleteStored(fileId: string, recordId: string): Promise<void> {
    const id = fromBase64Url(recordId)
    const proof = await sealRecord(this.#vault, id, DELETED_REVISION, new Uint8Array())
    await this.#api.deleteFile(fileId, toBase64Url(proof))
  }

  /** False if the server has no such upload, or has it as a finished file. */
  async #cancelUpload(fileId: string): Promise<boolean> {
    try {
      await this.#api.cancelUpload(fileId)
      return true
    } catch (error) {
      ignoreNotFound(error)
      return false
    }
  }

  /** Gives up an unfinished import. One that the server knows about is left alone. */
  async cancelImport(fileId: string): Promise<void> {
    await this.#stop(fileId)
    const entry = this.#local.get(fileId)
    // Its encryption may have ended at the last moment.
    if (entry?.sealed && entry.announced) return
    if (entry) await this.env.outbox.remove(fileId)
    else await this.#cancelUpload(fileId)
    this.#forgetFile(fileId)
  }

  #forgetFile(fileId: string): void {
    this.#files.delete(fileId)
    this.#sources.delete(fileId)
    this.#local.delete(fileId)
    void this.#open.get(fileId)?.then((file) => file.close())
    this.#open.delete(fileId)
  }

  // ── Import ─────────────────────────────────────────────────────────────────
  //
  // Encrypt first: `createImport` notes the file, `seal` writes it to this
  // device encrypted, and only then does `upload` begin. So no upload ever needs
  // the original again, and none of it needs a key.

  /** Notes an import, so that it can be named if it is interrupted. */
  async createImport(source: ImportSource): Promise<string> {
    const vault = this.#vault
    const fileId = randomBytes(16)
    const recordId = randomBytes(16)
    const chunkSize = this.env.chunkSize ?? core.defaultChunkSize()
    let context: FileContext
    try {
      context = new FileContext(fileId, FILE_VERSION, source.file.size, chunkSize)
    } catch {
      throw new ObscuraError(source.file.size === 0 ? 'source_unreadable' : 'file_too_large')
    }
    const { wrapped } = await createFileKey(vault, fileId, FILE_VERSION, context)
    const nothing = { width: 0, height: 0, durationMs: 0 }
    const record = describe({ ...source, ...nothing }, context, false, wrapped)
    const file = readRecord(toBase64Url(recordId), record)
    const entry: OutboxEntry = {
      vaultId: toBase64Url(vault.vaultId),
      fileId: file.item.fileId,
      recordId: file.item.id,
      addedMs: Date.now(),
      chunkCount: context.chunkCount,
      partBytes: context.paddedLength(context.chunkLength(0)) + OVERHEAD,
      draft: toBase64Url(await sealRecord(vault, recordId, PENDING_REVISION, record)),
    }
    await this.env.outbox.add(entry)
    this.#files.set(entry.fileId, file)
    this.#local.set(entry.fileId, entry)
    this.#sources.set(entry.fileId, source)
    return entry.fileId
  }

  /**
   * Encrypts the original into the outbox. Needs no network. Can be repeated
   * after a failure: the same content gives the same bytes, and changed content
   * can never meet an old nonce.
   */
  seal(fileId: string, details: MediaDetails, signal?: AbortSignal): Promise<Item> {
    return this.#during(fileId, signal, (active) => this.#seal(fileId, details, active))
  }

  async #seal(fileId: string, details: MediaDetails, signal: AbortSignal): Promise<Item> {
    const vault = this.#vault
    const { item, context, wrappedKey } = this.#file(fileId)
    const entry = this.#local.get(fileId)
    const source = this.#sources.get(fileId)
    if (!entry || entry.sealed || !source) throw new ObscuraError('source_unreadable')
    const needed = context.chunkCount * entry.partBytes + THUMBNAIL_MAX_BYTES
    if ((await this.env.outbox.freeBytes()) < needed) throw new ObscuraError('device_full')

    const keys = await this.#fileKeys(fileId)
    const importer = new core.Importer(context)
    const progress: ImportProgress = {
      type: 'import',
      phase: 'sealing',
      fileId,
      doneBytes: 0,
      totalBytes: context.originalLength,
      uploadedChunks: 0,
      skippedChunks: 0,
    }
    this.emit({ ...progress })
    const parts: SealedPart[] = []
    const write = async (name: PartName, object: Bytes, checksum: Bytes) => {
      parts.push({ name, size: object.length, checksum: toBase64Url(checksum) })
      await this.env.outbox.write(fileId, name, object)
    }
    // One chunk is written while the next one is encrypted.
    let writing = Promise.resolve()
    let manifest: Bytes
    try {
      for (let index = 0; index < context.chunkCount; index++) {
        signal.throwIfAborted()
        const chunk = await sealChunk(source.file, context, keys, importer, index)
        await writing
        this.#gauge.add(chunk.object.length)
        writing = write(index, chunk.object, chunk.checksum).finally(() =>
          this.#gauge.add(-chunk.object.length),
        )
        writing.catch(() => {})
        progress.doneBytes += context.chunkLength(index)
        this.emit({ ...progress })
      }
      await writing
      signal.throwIfAborted()
      manifest = importer.finish() as Bytes
    } catch (error) {
      await writing.catch(() => {})
      importer.free()
      throw error
    }

    const thumbnail = padThumbnail(details.thumbnail)
    if (thumbnail) {
      const object = await sealFileObject(keys, context, Kind.Thumbnail, 0, thumbnail)
      await write('thumbnail', object, await sha256(object))
    }
    const object = await sealFileObject(keys, context, Kind.Manifest, 0, manifest)
    await write('manifest', object, await sha256(object))

    const plain = describe({ ...item, ...details }, context, !!thumbnail, wrappedKey, item.parent)
    const record = await sealRecord(vault, fromBase64Url(item.id), PUBLISHED_REVISION, plain)
    signal.throwIfAborted()
    const complete = { ...entry, sealed: { record: toBase64Url(record), parts } }
    await this.env.outbox.update(complete)
    const file = readRecord(item.id, plain)
    this.#files.set(fileId, file)
    this.#local.set(fileId, complete)
    this.#sources.delete(fileId)
    return { ...file.item, onlyHere: true }
  }

  /**
   * Moves an encrypted import to the server and removes the copy on this device
   * once the server has all of it. Returns false if another device has deleted
   * the item in the meantime.
   */
  upload(fileId: string, signal?: AbortSignal): Promise<boolean> {
    return this.#during(fileId, signal, (active) => this.#upload(fileId, active))
  }

  async #upload(fileId: string, signal: AbortSignal): Promise<boolean> {
    const { item } = this.#file(fileId)
    const entry = this.#local.get(fileId)
    if (!entry?.sealed) throw new ObscuraError('not_found')
    const report = (progress: UploadProgress) =>
      this.emit({ type: 'import', phase: 'uploading', fileId, ...progress })
    const hold = (bytes: number) => this.#gauge.add(bytes)
    let stored = true
    try {
      await upload(this.#api, this.env.outbox, entry, report, hold, signal)
    } catch (error) {
      if (!(error instanceof ObscuraError && error.code === 'conflict')) throw error
      // The server knows the item: stored earlier with the answer lost, or
      // deleted since. It has to show the record that proves one or the other.
      const record = (await this.#api.records(signal)).find(({ id }) => id === entry.recordId)
      const state = record && (await this.#openRecord(record.id, record.revision, record.body))
      if (!state || state === 'invalid') throw error
      stored = state !== 'deleted'
    }
    const memory = await this.#remember()
    if (stored) memory.addLive(item)
    else memory.addDeleted(item.id)
    await memory.save()
    await this.env.outbox.remove(fileId)
    this.#local.delete(fileId)
    if (!stored) this.#forgetFile(fileId)
    return stored
  }

  // ── Viewing and export ─────────────────────────────────────────────────────

  async thumbnail(fileId: string, signal?: AbortSignal): Promise<ArrayBuffer> {
    const { context } = this.#file(fileId)
    const [keys, object] = await Promise.all([
      this.#fileKeys(fileId),
      this.#part(fileId, 'thumbnail', signal),
    ])
    return (await openFileObject(keys, context, Kind.Thumbnail, 0, object)).buffer
  }

  /** An encrypted part, from this device while it is here, else from the server. */
  async #part(fileId: string, name: PartName, signal?: AbortSignal): Promise<Bytes> {
    const local = this.#local.has(fileId)
      ? await this.env.outbox.read(fileId, name).catch(() => undefined)
      : undefined
    return local ?? this.#api.getPart(fileId, name, signal)
  }

  #fileKeys(fileId: string): Promise<FileKeys> {
    const { context, wrappedKey } = this.#file(fileId)
    return openFileKey(this.#vault, wrappedKey, fromBase64Url(fileId), FILE_VERSION, context)
  }

  #openFile(fileId: string): Promise<OpenFile> {
    const existing = this.#open.get(fileId)
    if (existing) return existing
    const opening = this.#loadManifest(fileId)
    this.#open.set(fileId, opening)
    opening.catch(() => this.#open.delete(fileId))
    const streaming = new Set([...this.#streams.values()].map((stream) => stream.file.fileId))
    for (const [oldest, file] of this.#open) {
      if (this.#open.size <= OPEN_FILES) break
      if (oldest === fileId || streaming.has(oldest)) continue
      this.#open.delete(oldest)
      file.then((open) => open.close()).catch(() => {})
    }
    return opening
  }

  async #loadManifest(fileId: string): Promise<OpenFile> {
    const { context } = this.#file(fileId)
    const [keys, object] = await Promise.all([
      this.#fileKeys(fileId),
      this.#part(fileId, 'manifest'),
    ])
    const plain = await openFileObject(keys, context, Kind.Manifest, 0, object)
    let manifest: Manifest
    try {
      manifest = new Manifest(plain, fromBase64Url(fileId), FILE_VERSION)
    } catch (error) {
      throw new ObscuraError('integrity', undefined, error instanceof Error ? error.message : '')
    }
    const { originalLength, chunkSize } = manifest.context
    if (originalLength !== context.originalLength || chunkSize !== context.chunkSize) {
      throw new ObscuraError('integrity')
    }
    const load = (name: PartName, signal?: AbortSignal) => this.#part(fileId, name, signal)
    return new OpenFile(fileId, context, manifest, keys, load, this.#gauge)
  }

  /** The complete original, verified before it is returned. */
  async readFile(
    fileId: string,
    signal?: AbortSignal,
    onProgress?: (bytes: number) => void,
  ): Promise<{ blob: Blob; digest: string }> {
    const file = await this.#openFile(fileId)
    const parts: Blob[] = []
    const chunks = file.export(signal)
    let done = 0
    for (;;) {
      const next = await chunks.next()
      signal?.throwIfAborted()
      if (next.done) {
        return { blob: new Blob(parts, { type: this.#file(fileId).item.mime }), digest: next.value }
      }
      // Blobs live outside the script heap, so the chunk itself can be freed.
      parts.push(new Blob([next.value]))
      done += next.value.length
      onProgress?.(done)
    }
  }

  /** Runs a full export into nothing and reports the verified digest. */
  async verifyFile(fileId: string, signal?: AbortSignal): Promise<string> {
    const chunks = (await this.#openFile(fileId)).export(signal)
    for (;;) {
      const next = await chunks.next()
      if (next.done) return next.value
      signal?.throwIfAborted()
    }
  }

  /**
   * Registers a file for the service worker, under a random name. An export ends
   * with its first use, a film with its viewer.
   */
  async openStream(fileId: string, purpose: 'play' | 'export'): Promise<string> {
    const { item } = this.#file(fileId)
    const token = toBase64Url(randomBytes(16))
    this.#streams.set(token, {
      file: await this.#openFile(fileId),
      mime: purpose === 'play' ? playableType(item.mime) : item.mime,
      durationMs: item.durationMs,
      ...(purpose === 'export'
        ? {
            downloadName: item.name,
            onExported: (outcome) => {
              // One request is one copy. A second one gets nothing.
              this.#streams.delete(token)
              this.emit({ type: 'export', fileId, token, outcome })
            },
          }
        : {}),
    })
    return token
  }

  closeStream(token: string): void {
    this.#streams.delete(token)
  }

  serveStream(token: string, range: string | null, port: MessagePort): void {
    const stream = this.#streams.get(token)
    if (stream) {
      void serveStream(stream, range, port)
    } else {
      port.postMessage({ type: 'error' })
      port.close()
    }
  }

  stats(): { peakBufferedBytes: number } {
    return { peakBufferedBytes: this.#gauge.peak }
  }
}

function ignoreNotFound(error: unknown): void {
  if (asObscuraError(error).code !== 'not_found') throw error
}

const describeUnfinished = (
  { fileId, name, size }: Item,
  place: UnfinishedImport['place'],
): UnfinishedImport => ({ fileId, name, size, place })

/** Zeros after the end of a JPEG are ignored by decoders and hide its length. */
function padThumbnail(thumbnail: ArrayBuffer | undefined): Bytes | undefined {
  const limit = THUMBNAIL_MAX_BYTES - OVERHEAD
  if (!thumbnail || thumbnail.byteLength > limit) return undefined
  const step = 16 * 1024
  const frame = new Uint8Array(Math.min(limit, Math.ceil(thumbnail.byteLength / step) * step))
  frame.set(new Uint8Array(thumbnail))
  return frame
}

function describe(
  source: Omit<ImportSource, 'file'> & Omit<MediaDetails, 'thumbnail'>,
  context: FileContext,
  hasThumbnail: boolean,
  wrappedKey: Uint8Array,
  parent?: string | null,
): Bytes {
  const record = ItemRecord.file(
    parent ? fromBase64Url(parent) : undefined,
    cleanName(source.name),
    source.createdMs,
    context,
    source.mime,
    source.width,
    source.height,
    source.durationMs,
    hasThumbnail,
    wrappedKey,
  )
  try {
    return record.encode() as Bytes
  } finally {
    record.free()
  }
}

function readRecord(id: string, plain: Uint8Array): StoredFile {
  const record = ItemRecord.decode(plain)
  try {
    const { context, fileId, wrappedKey, parent } = record
    if (!context || !fileId || !wrappedKey) throw new ObscuraError('integrity')
    const [width = 0, height = 0, durationMs = 0] = record.dimensions ?? []
    return {
      context,
      wrappedKey,
      item: {
        id,
        fileId: toBase64Url(fileId),
        parent: parent ? toBase64Url(parent) : null,
        name: record.name,
        mime: record.mime ?? 'application/octet-stream',
        size: context.originalLength,
        width,
        height,
        durationMs,
        createdMs: record.createdMs,
        hasThumbnail: record.hasThumbnail,
        onlyHere: false,
      },
    }
  } finally {
    record.free()
  }
}

/**
 * Fits a file name into the format limits and keeps its extension. Characters
 * that reverse the reading direction could disguise that extension.
 */
export function cleanName(name: string): string {
  const clean = name.replace(/[\p{Cc}\p{Bidi_Control}/\\]/gu, '_').trim() || 'Untitled'
  const size = (text: string) => new TextEncoder().encode(text).length
  if (size(clean) <= 255) return clean
  const dot = clean.lastIndexOf('.')
  const extension = dot > 0 && clean.length - dot <= 10 ? clean.slice(dot) : ''
  let stem = [...clean.slice(0, clean.length - extension.length)]
  while (size(stem.join('') + extension) > 255) stem = stem.slice(0, -1)
  return stem.join('') + extension
}

/** iPhone movies are QuickTime files that every browser plays as MP4. */
const playableType = (mime: string) => (mime === 'video/quicktime' ? 'video/mp4' : mime)
