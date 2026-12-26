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
import { sealChunk } from './pipeline'
import type {
  AssertionPayload,
  EnrollFinishRequest,
  RegistrationPayload,
  VaultResponse,
} from './protocol'
import { THUMBNAIL_MAX_BYTES } from './protocol'
import type { Enrollment, EnrollmentStore, KdfParams } from './store'

const UPLOADS_IN_FLIGHT = 4
const OPEN_FILES = 3
const FILE_VERSION = 1
const PENDING_REVISION = 0
const PUBLISHED_REVISION = 1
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
}

export interface PendingImport extends Item {
  confirmedChunks: number
  chunkCount: number
  /** False after a reload or lock: the user has to choose the file again. */
  sourceAvailable: boolean
}

export interface Library {
  items: Item[]
  pending: PendingImport[]
  /** Records that failed authentication. Never silently hidden. */
  damaged: number
}

export interface MediaDetails {
  width: number
  height: number
  durationMs: number
  thumbnail?: ArrayBuffer
}

export interface ImportSource extends MediaDetails {
  file: Blob
  name: string
  mime: string
  createdMs: number
  parent?: string
}

export interface ImportProgress {
  type: 'import'
  fileId: string
  doneBytes: number
  totalBytes: number
  uploadedChunks: number
  /** Chunks found intact on the server, not sent again. */
  skippedChunks: number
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
  readonly #sources = new Map<string, Blob>()
  readonly #open = new Map<string, Promise<OpenFile>>()
  readonly #streams = new Map<string, MediaStream>()
  #draft: Draft | undefined
  #signIn: Promise<SignIn> | undefined
  #pinKey: Promise<Bytes> | undefined
  #keys: VaultKeys | undefined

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

  async library(signal?: AbortSignal): Promise<Library> {
    const vault = this.#vault
    const [records, uploads] = await Promise.all([
      this.#api.records(signal),
      this.#api.uploads(signal),
    ])
    let damaged = 0
    const decode = async (id: string, revision: number, body: string, expected: number) => {
      try {
        // Otherwise the server could pass off an unfinished version as the last.
        if (revision !== expected) throw new ObscuraError('integrity')
        const plain = await openRecord(vault, fromBase64Url(id), revision, fromBase64Url(body))
        return readRecord(id, plain)
      } catch {
        damaged++
        return undefined
      }
    }
    const published = await Promise.all(
      records.map(({ id, revision, body }) =>
        body === null ? undefined : decode(id, revision, body, PUBLISHED_REVISION),
      ),
    )
    const pending = await Promise.all(
      uploads.map(async (upload) => {
        const file = await decode(
          upload.recordId,
          PENDING_REVISION,
          upload.record,
          PENDING_REVISION,
        )
        if (!file) return undefined
        const confirmed = await this.#api.confirmedChunks(upload.id, signal).catch((error) => {
          // Published or given up a moment ago, perhaps on another device.
          if (asObscuraError(error).code === 'not_found') return undefined
          throw error
        })
        if (!confirmed) return undefined
        this.#files.set(upload.id, file)
        return {
          ...file.item,
          confirmedChunks: confirmed.size,
          chunkCount: upload.chunkCount,
          sourceAvailable: this.#sources.has(upload.id),
        }
      }),
    )
    const items: Item[] = []
    for (const file of published) {
      if (!file) continue
      this.#files.set(file.item.fileId, file)
      items.push(file.item)
    }
    return { items, pending: pending.filter((entry) => entry !== undefined), damaged }
  }

  #file(fileId: string): StoredFile {
    const file = this.#files.get(fileId)
    if (!file) throw new ObscuraError('not_found')
    return file
  }

  async deleteFile(fileId: string): Promise<void> {
    await this.#api.deleteFile(fileId)
    this.#forgetFile(fileId)
  }

  /** Gives up an import. A file that is published after all stays. */
  async cancelImport(fileId: string): Promise<void> {
    try {
      await this.#api.cancelUpload(fileId)
    } catch (error) {
      if (asObscuraError(error).code !== 'not_found') throw error
    }
    this.#forgetFile(fileId)
  }

  #forgetFile(fileId: string): void {
    this.#files.delete(fileId)
    this.#sources.delete(fileId)
    void this.#open.get(fileId)?.then((file) => file.close())
    this.#open.delete(fileId)
  }

  // ── Import ─────────────────────────────────────────────────────────────────

  /** Reserves the upload and returns its id. `transfer` does the rest. */
  async createImport(source: ImportSource, signal?: AbortSignal): Promise<Item> {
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
    const record = describe(source, context, false, wrapped)
    const file = readRecord(toBase64Url(recordId), record)
    const sealed = await sealRecord(vault, recordId, PENDING_REVISION, record)
    await this.#api.createUpload(
      {
        id: file.item.fileId,
        recordId: file.item.id,
        chunkCount: context.chunkCount,
        partBytes: context.paddedLength(context.chunkLength(0)) + OVERHEAD,
        record: toBase64Url(sealed),
      },
      signal,
    )
    this.#files.set(file.item.fileId, file)
    this.#sources.set(file.item.fileId, source.file)
    return file.item
  }

  /** Supplies the original again after a reload or lock. */
  attachSource(fileId: string, source: Blob): void {
    if (source.size !== this.#file(fileId).item.size) throw new ObscuraError('source_changed')
    this.#sources.set(fileId, source)
  }

  /**
   * Encrypts and uploads whatever the server does not have yet, then publishes.
   *
   * Works the same for a new import and a resumed one. Every chunk is encrypted
   * again; because sealing is deterministic, a chunk that is already stored must
   * match bit for bit. A mismatch means the chosen file is not the original.
   */
  async transfer(fileId: string, details: MediaDetails, signal?: AbortSignal): Promise<Item> {
    const vault = this.#vault
    const { item, context, wrappedKey } = this.#file(fileId)
    const source = this.#sources.get(fileId)
    if (!source) throw new ObscuraError('source_unreadable')
    const id = fromBase64Url(fileId)
    const keys = await openFileKey(vault, wrappedKey, id, FILE_VERSION, context)
    let confirmed: Map<number, string>
    try {
      confirmed = await this.#api.confirmedChunks(fileId, signal)
    } catch (error) {
      if (asObscuraError(error).code !== 'not_found') throw error
      // No longer pending. An earlier publish may have worked with its answer lost.
      const { items } = await this.library(signal)
      const published = items.find((entry) => entry.fileId === fileId)
      if (!published) throw error
      this.#sources.delete(fileId)
      return published
    }
    const importer = new core.Importer(context)
    const progress: ImportProgress = {
      type: 'import',
      fileId,
      doneBytes: 0,
      totalBytes: context.originalLength,
      uploadedChunks: 0,
      skippedChunks: 0,
    }
    this.emit({ ...progress })

    const failure = new AbortController()
    const active = signal ? AbortSignal.any([signal, failure.signal]) : failure.signal
    const uploads = new Set<Promise<void>>()
    const advance = (index: number, kind: 'uploadedChunks' | 'skippedChunks') => {
      progress[kind]++
      progress.doneBytes += context.chunkLength(index)
      this.emit({ ...progress })
    }
    try {
      for (let index = 0; index < context.chunkCount; index++) {
        while (uploads.size >= UPLOADS_IN_FLIGHT) await Promise.race(uploads)
        active.throwIfAborted()
        const chunk = await sealChunk(source, context, keys, importer, index)
        const existing = confirmed.get(index)
        if (existing !== undefined) {
          if (existing !== toBase64Url(chunk.checksum)) throw new ObscuraError('source_changed')
          advance(index, 'skippedChunks')
          continue
        }
        const size = chunk.object.length
        this.#gauge.add(size)
        const upload = this.#api
          .putPart(fileId, index, chunk.object, chunk.checksum, active)
          .then(() => advance(index, 'uploadedChunks'))
          .catch((error: unknown) => {
            // The server holds other bytes for this chunk: same cause as above.
            const conflict = error instanceof ObscuraError && error.code === 'conflict'
            const reason = conflict ? new ObscuraError('source_changed') : error
            failure.abort(reason)
            throw reason
          })
          .finally(() => {
            uploads.delete(upload)
            this.#gauge.add(-size)
          })
        upload.catch(() => {})
        uploads.add(upload)
      }
      await Promise.all(uploads)
      active.throwIfAborted()
    } catch (error) {
      failure.abort(error)
      await Promise.allSettled(uploads)
      importer.free()
      throw asObscuraError(signal?.aborted ? signal.reason : error)
    }

    const hasThumbnail = await this.#putThumbnail(fileId, context, keys, details.thumbnail, signal)
    const manifest = await sealFileObject(
      keys,
      context,
      Kind.Manifest,
      0,
      importer.finish() as Bytes,
    )
    await this.#api.putPart(fileId, 'manifest', manifest, await sha256(manifest), signal)

    const plain = describe({ ...item, ...details }, context, hasThumbnail, wrappedKey, item.parent)
    const recordId = fromBase64Url(item.id)
    const sealed = await sealRecord(vault, recordId, PUBLISHED_REVISION, plain)
    await this.#api.publish(fileId, toBase64Url(sealed), signal)
    const file = readRecord(item.id, plain)
    this.#files.set(fileId, file)
    this.#sources.delete(fileId)
    return file.item
  }

  async #putThumbnail(
    fileId: string,
    context: FileContext,
    keys: FileKeys,
    thumbnail: ArrayBuffer | undefined,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!thumbnail || thumbnail.byteLength > THUMBNAIL_MAX_BYTES - OVERHEAD) return false
    // Zeros after the end of a JPEG are ignored by decoders and hide its length.
    const step = 16 * 1024
    const limit = THUMBNAIL_MAX_BYTES - OVERHEAD
    const frame = new Uint8Array(Math.min(limit, Math.ceil(thumbnail.byteLength / step) * step))
    frame.set(new Uint8Array(thumbnail))
    const object = await sealFileObject(keys, context, Kind.Thumbnail, 0, frame)
    try {
      await this.#api.putPart(fileId, 'thumbnail', object, await sha256(object), signal)
    } catch (error) {
      // A resumed import may render the thumbnail differently. The first stays.
      if (!(error instanceof ObscuraError && error.code === 'conflict')) throw error
    }
    return true
  }

  // ── Viewing and export ─────────────────────────────────────────────────────

  async thumbnail(fileId: string, signal?: AbortSignal): Promise<ArrayBuffer> {
    const { context } = this.#file(fileId)
    const [keys, object] = await Promise.all([
      this.#fileKeys(fileId),
      this.#api.getPart(fileId, 'thumbnail', signal),
    ])
    return (await openFileObject(keys, context, Kind.Thumbnail, 0, object)).buffer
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
      this.#api.getPart(fileId, 'manifest'),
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
    return new OpenFile(fileId, context, manifest, keys, this.#api, this.#gauge)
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

function describe(
  source: Omit<ImportSource, 'file' | 'parent' | 'thumbnail'>,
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
