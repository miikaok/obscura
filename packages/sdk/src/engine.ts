// The vault itself. Lives in a dedicated worker that is terminated on lock, so
// everything held here disappears with it.
import { generateMnemonic, mnemonicToEntropy, validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { attemptState } from './attempts'
import {
  type Backup,
  type BackupGaps,
  type BackupItem,
  bytesOf,
  isSealed,
  planVolumes,
  readBackup,
  readPart,
  type SealedEntry,
  type Volume,
  writeVolume,
} from './backup'
import { Bucket, type Delay, type Fetch, type StorageAccess } from './bucket'
import { type Bytes, fromBase64Url, randomBytes, sha256, toBase64Url, utf8, wipe } from './bytes'
import { core, FileContext, ItemRecord, Kind, Manifest } from './core'
import { asObscuraError, isCode, ObscuraError } from './errors'
import {
  createDeviceKey,
  createFileKey,
  deriveRecoveryKeys,
  deriveVaultKeys,
  deviceWrapKey,
  type FileKeys,
  importSecret,
  OVERHEAD,
  openAccess,
  openFileKey,
  openFileObject,
  openRecord,
  sealAccess,
  sealFileObject,
  sealRecord,
  unwrapVaultKeyForDevice,
  unwrapVaultKeyForRecovery,
  type VaultKeys,
  wrapVaultKeyForDevice,
  wrapVaultKeyForRecovery,
} from './keys'
import {
  checkAccess,
  forEach,
  type PartName,
  Revision,
  type Revisions,
  readVaultHeader,
  THUMBNAIL_MAX_BYTES,
  VaultFolder,
  type VaultHeader,
  writeVaultHeader,
} from './layout'
import {
  type Download,
  type ExportOutcome,
  exportPieces,
  Gauge,
  type MediaStream,
  OpenFile,
  serveStream,
} from './media'
import { type MemoryStore, type Remembered, VaultMemory } from './memory'
import type { Outbox, OutboxEntry, SealedPart } from './outbox'
import { sealChunk } from './pipeline'
import type { Enrollment, EnrollmentStore, KdfParams, RecordCache } from './store'
import { type UploadProgress, upload, type Verdict } from './uploader'

const OPEN_FILES = 3
const FILE_VERSION = 1
/** More records than this that cannot be read are an outage of the storage. */
const MAX_UNREADABLE = 5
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
  /** Encrypted, but not in the storage yet. Never so in a vault without a storage. */
  onlyHere: boolean
}

/** An import whose encryption never finished, or that belongs to another device. */
export interface UnfinishedImport {
  fileId: string
  name: string
  size: number
  /** `here`: the original has to be chosen again, or with `backup`, the backup. */
  place: 'here' | 'backup' | 'elsewhere'
}

export interface Library {
  /** Whether the vault is kept on this device only. Another window may change it. */
  local: boolean
  items: Item[]
  unfinished: UnfinishedImport[]
  /** Records that failed authentication. Never silently hidden. */
  damaged: number
  /** Items this device knows of, which the storage left out without proof. */
  missing: Remembered[]
  /** Deleted items that the storage lists again. */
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
  /** For a file of a backup, its name. */
  fileId: string
  /** Tells apart several exports of the same file. */
  token: string
  outcome: ExportOutcome
}

export type EngineEvent = ImportProgress | ExportResult

/** Where a vault is kept, as the user or the deployment says. */
export interface StorageSettings extends StorageAccess {
  /** The app stops importing there. Null: only the provider sets a limit. */
  capBytes: number | null
}

/** Where the vault to open is. */
export type VaultSource =
  | { from: 'storage'; settings: StorageSettings }
  | { from: 'device' }
  | { from: 'backup'; files: Blob[] }

/** One file of a planned backup. */
export interface BackupFile {
  name: string
  items: number
  bytes: number
}

export interface BackupPlan {
  files: BackupFile[]
  /** Names of items that this device has damaged. They are left out. */
  damaged: string[]
}

export interface BackupCheck {
  /** Items of the vault that the chosen files hold completely. */
  confirmed: number
  /** Items of the vault that are in the chosen files, but not intact. */
  damaged: number
  /** Items of the vault that are not in the chosen files. */
  missing: number
  /** Items in the chosen files that the vault no longer has. Nothing to compare. */
  gone: number
  /** Items that no checked backup holds, whichever files were chosen now. */
  left: number
  /** A file ends too early. */
  cutOff: boolean
}

export interface RestoreResult extends BackupGaps {
  /** How many items of the backed up vault are in none of the chosen files. */
  lacking: number
  restored: number
  /** Items that were in the vault, but damaged, and are whole again. */
  repaired: number
  /** Items that were in the vault already. */
  present: number
  /** Items that were deleted here, and were therefore left out. */
  deleted: number
  /** Items that the files hold only in part, or altered. */
  damaged: number
}

type RestoreOutcome = 'restored' | 'repaired' | 'present' | 'deleted' | 'damaged'

export interface VaultStatus {
  usedBytes: number
  /** Only for a vault on this device. */
  backup?: {
    /** Items that no checked backup holds. */
    left: number
    lastMs: number | null
  }
  capBytes: number | null
  /** Whether the passkey may sync to the owner's other devices. */
  credentialSyncable: boolean
}

export interface PasskeyOffer {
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
  /** Wrong PINs on this device since the last unlock. */
  failuresBefore: number
  /** Whether the vault is kept on this device only. */
  local: boolean
}

export interface Environment {
  fetch: Fetch
  store: EnrollmentStore
  memory: MemoryStore
  records: RecordCache
  outbox: Outbox
  stretchPin(pin: Bytes, salt: Bytes, params: KdfParams): Promise<Bytes>
  delay?: Delay
  chunkSize?: number
  /** Size at which a backup starts another file. */
  volumeBytes?: number
}

/** Enrollment in progress. Holds the raw vault key until it has been wrapped. */
interface Draft {
  vaultId: Bytes
  enrollmentId: Bytes
  vaultKey: Bytes
  salt: Bytes
  prfSalt: Bytes
  /** Null: the vault stays on this device. */
  settings: StorageSettings | null
  /** What is left to write, to the storage or to this device. */
  header?: VaultHeader
  enrollment?: Enrollment
}

interface StoredFile {
  item: Item
  wrappedKey: Uint8Array
  context: FileContext
}

interface Session {
  keys: VaultKeys
  /** Undefined if the vault is kept on this device only. */
  folder: VaultFolder | undefined
  /** Address of that storage. */
  url: string | undefined
  capBytes: number | null
  credentialSyncable: boolean
}

/** What the storage can prove about one record. */
interface Facts {
  live?: StoredFile
  /** The sealed form of `live`. */
  body?: Bytes
  deleted: boolean
  cancelled: boolean
}

export class VaultEngine {
  readonly #gauge = new Gauge()
  readonly #files = new Map<string, StoredFile>()
  /** Originals of imports that this session has not encrypted yet. */
  readonly #sources = new Map<string, ImportSource>()
  /** Imports whose encrypted parts are, or will be, on this device. */
  readonly #local = new Map<string, OutboxEntry>()
  readonly #open = new Map<string, Promise<OpenFile>>()
  readonly #streams = new Map<string, MediaStream | Download>()
  #draft: Draft | undefined
  #enrollment: Promise<Enrollment> | undefined
  #pinKey: Promise<Bytes> | undefined
  #session: Session | undefined
  #memory: Promise<VaultMemory> | undefined
  /** Imports that are being encrypted or uploaded right now. */
  readonly #work = new Map<string, { abort: AbortController; done: Promise<unknown> }>()
  /** Records of unfinished imports that belong to other devices, by file. */
  readonly #elsewhere = new Map<string, string>()
  /** What the last look at the library could not explain. */
  #unexplained: string[] = []
  /** Bytes in the storage, counted once and then kept up to date. */
  #used: Promise<number> | undefined
  /** Items whose remains are being removed. */
  readonly #tidying = new Map<string, Promise<void>>()
  #mayRemove = true
  /** Records in the storage at the last look. Undefined before the first one. */
  #listed: ReadonlySet<string> | undefined
  /** The files of the latest backup plan. */
  #volumes: Volume[] = []

  constructor(
    private readonly env: Environment,
    private readonly emit: (event: EngineEvent) => void,
  ) {}

  // ── Enrollment and unlock ──────────────────────────────────────────────────

  /**
   * `onDevice`: it keeps a vault of its own, which may have lost its enrollment.
   * `waiting`: items whose upload never ended, and whose only copy may be here.
   */
  async status(): Promise<{ enrolled: boolean; onDevice: boolean; waiting: number }> {
    const { store } = this.env
    const [enrollment, header, waiting] = await Promise.all([
      store.load(),
      store.localVault(),
      this.#waiting().catch(() => 0),
    ])
    return { enrolled: enrollment !== undefined, onDevice: header !== undefined, waiting }
  }

  /** Items on this device, except those of the given vault. */
  async #waiting(except?: Bytes): Promise<number> {
    const own = except && toBase64Url(except)
    const entries = await this.env.outbox.entries()
    return entries.filter((entry) => isSealed(entry) && !entry.deleted && entry.vaultId !== own)
      .length
  }

  /**
   * Deletes the vault on this device, which the user can no longer open. Without
   * one, deletes what is still waiting for its upload.
   */
  async eraseLocalVault(): Promise<void> {
    const header = await this.env.store.localVault()
    if (!header) {
      for (const { fileId } of await this.env.outbox.entries()) {
        await this.env.outbox.remove(fileId)
      }
      return
    }
    const vaultId = toBase64Url(header.vaultId)
    for (const entry of await this.env.outbox.entries()) {
      if (entry.vaultId === vaultId) await this.env.outbox.remove(entry.fileId)
    }
    await this.env.memory.remove(header.vaultId)
    // Last, because it is what shows that something is left to erase.
    await this.env.store.eraseLocalVault()
  }

  /** While someone waits at a form, a failure is shown and not tried again. */
  #bucket(access: StorageAccess, retry: boolean): Bucket {
    return new Bucket(this.env.fetch, access, { retry, delay: this.env.delay })
  }

  /** Without settings, the vault stays on this device. */
  async beginCreate(settings: StorageSettings | null): Promise<EnrollmentOffer> {
    if ((await this.env.store.localVault()) || (await this.#waiting())) {
      throw new ObscuraError('device_in_use')
    }
    if (settings) {
      const bucket = this.#bucket(settings, false)
      await explainFailure(async () => {
        if (await readVaultHeader(bucket)) throw new ObscuraError('vault_exists')
        await checkAccess(bucket)
      })
    }
    const vaultId = randomBytes(16)
    const vaultKey = randomBytes(32)
    const recoveryPhrase = generateMnemonic(wordlist, RECOVERY_BITS)
    const secret = Uint8Array.from(mnemonicToEntropy(recoveryPhrase, wordlist))
    const recovery = await deriveRecoveryKeys(secret)
    wipe(secret)
    const wrappedVaultKey = await wrapVaultKeyForRecovery(recovery, vaultId, vaultKey)
    this.#dropSecrets()
    const header = { vaultId, recoveryId: recovery.id, wrappedVaultKey }
    this.#draft = { ...newDraft(settings, vaultId, vaultKey), header }
    return { prfSalt: this.#draft.prfSalt, recoveryPhrase }
  }

  async beginRecover(source: VaultSource, phrase: string): Promise<EnrollmentOffer> {
    const normalized = phrase.trim().toLowerCase().split(/\s+/).join(' ')
    if (!validateMnemonic(normalized, wordlist) || normalized.split(' ').length !== 24) {
      throw new ObscuraError('invalid_recovery_phrase')
    }
    const header = await this.#findVault(source)
    if (!header) throw new ObscuraError('vault_missing')
    const { vaultId, recoveryId, wrappedVaultKey } = header
    const secret = Uint8Array.from(mnemonicToEntropy(normalized, wordlist))
    const recovery = await deriveRecoveryKeys(secret)
    wipe(secret)
    if (toBase64Url(recovery.id) !== toBase64Url(recoveryId)) {
      throw new ObscuraError('recovery_rejected')
    }
    const vaultKey = await unwrapVaultKeyForRecovery(recovery, vaultId, wrappedVaultKey)
    this.#dropSecrets()
    const fromStorage = source.from === 'storage'
    this.#draft = {
      ...newDraft(fromStorage ? source.settings : null, vaultId, vaultKey),
      ...(fromStorage ? {} : { header }),
    }
    return { prfSalt: this.#draft.prfSalt }
  }

  async #findVault(source: VaultSource): Promise<VaultHeader | undefined> {
    if (source.from === 'storage') {
      const bucket = this.#bucket(source.settings, false)
      return explainFailure(async () => {
        const found = await readVaultHeader(bucket)
        if (found) await this.#mayReplace(found)
        if (found) await checkAccess(bucket)
        return found
      })
    }
    if (source.from === 'device') return this.env.store.localVault()
    const { header } = await readBackup(source.files)
    await this.#mayReplace(header)
    // A vault on this device would keep them from being uploaded.
    if (await this.#waiting(header.vaultId)) throw new ObscuraError('device_in_use')
    return header
  }

  /** Another vault on this device would lose its PIN and passkey without a word. */
  async #mayReplace(header: VaultHeader): Promise<void> {
    const here = await this.env.store.localVault()
    if (here && !sameVault(here, header)) throw new ObscuraError('device_in_use')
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
    const enrollment = this.#draft ? undefined : await this.#enrollment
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
    credentialId: Bytes
    syncable: boolean
    prf: Bytes
  }): Promise<SessionInfo> {
    const draft = this.#draft
    if (!draft) throw new ObscuraError('unexpected')
    const { vaultId, enrollmentId, salt, prfSalt, vaultKey, settings } = draft
    const secrets = [input.prf]
    try {
      const pinKey = await this.#takePinKey()
      secrets.push(pinKey)
      const deviceKey = await createDeviceKey()
      const wrapKey = await deviceWrapKey({ pinKey, deviceKey, prf: input.prf }, draft)
      const keys = await deriveVaultKeys(await importSecret(vaultKey), vaultId)
      draft.enrollment = {
        schema: 3,
        vaultId,
        enrollmentId,
        credentialId: input.credentialId,
        syncable: input.syncable,
        salt,
        prfSalt,
        deviceKey,
        wrappedVaultKey: await wrapVaultKeyForDevice(wrapKey, vaultId, enrollmentId, vaultKey),
        storage: await sealSettings(keys, enrollmentId, settings),
        kdf: KDF,
      }
    } finally {
      wipe(...secrets)
    }
    return this.submitEnrollment()
  }

  /** The last step of an enrollment. Safe to repeat after a network failure. */
  async submitEnrollment(): Promise<SessionInfo> {
    const draft = this.#draft
    if (!draft?.enrollment) throw new ObscuraError('unexpected')
    // The vault first: with the recovery phrase it is complete without this device.
    const { header, settings, vaultKey, vaultId } = draft
    if (header && settings) await writeVaultHeader(this.#bucket(settings, false), header)
    const { enrollment } = draft
    await this.env.store.save(enrollment, settings ? undefined : header)
    const keys = await deriveVaultKeys(await importSecret(vaultKey), vaultId)
    this.#dropSecrets()
    this.#start(keys, settings, enrollment)
    return { failuresBefore: 0, local: settings === null }
  }

  #start(keys: VaultKeys, settings: StorageSettings | null, { syncable }: Enrollment): void {
    this.#mayRemove = true
    this.#listed = undefined
    const folder = settings && new VaultFolder(this.#bucket(settings, true), keys.vaultId)
    this.#session = {
      keys,
      folder: folder ?? undefined,
      url: settings?.url,
      capBytes: settings?.capBytes ?? null,
      credentialSyncable: syncable,
    }
  }

  async beginUnlock(): Promise<UnlockOffer> {
    this.#dropSecrets()
    // Assigned before anything is awaited, so that `stretchPin` can wait for it.
    const loading = this.env.store.load().then((enrollment) => {
      if (!enrollment) throw new ObscuraError('not_enrolled')
      return enrollment
    })
    loading.catch(() => {})
    this.#enrollment = loading
    const { prfSalt, credentialId } = await loading
    return { prfSalt, credentialId }
  }

  /**
   * Opens the vault on this device alone. The attempt is counted before the PIN
   * is checked, and the last wrong one makes this device forget the vault.
   */
  async unlock(input: { prf: Bytes }): Promise<SessionInfo> {
    const { prf } = input
    const secrets = [prf]
    const { store } = this.env
    try {
      const enrollment = await this.#enrollment
      if (!enrollment) throw new ObscuraError('not_enrolled')
      const pinKey = await this.#takePinKey()
      secrets.push(pinKey)
      const { vaultId, enrollmentId, deviceKey, wrappedVaultKey } = enrollment
      const now = Date.now()
      const { admitted, attempts } = await store.countAttempt(now)
      const state = attemptState(attempts, now)
      if (state.remaining === 0 && !admitted) {
        await store.clear()
        throw new ObscuraError('enrollment_destroyed')
      }
      if (!admitted) throw new ObscuraError('pin_wait', state)
      let vaultKey: CryptoKey
      try {
        const wrapKey = await deviceWrapKey({ pinKey, deviceKey, prf }, enrollment)
        vaultKey = await unwrapVaultKeyForDevice(wrapKey, vaultId, enrollmentId, wrappedVaultKey)
      } catch (error) {
        if (!isCode(error, 'unwrap_failed')) throw error
        if (state.remaining > 0) throw new ObscuraError('pin_incorrect', state)
        await store.clear()
        throw new ObscuraError('enrollment_destroyed')
      }
      await store.resetAttempts()
      const keys = await deriveVaultKeys(vaultKey, vaultId)
      const settings = await openSettings(keys, enrollmentId, enrollment.storage)
      this.#start(keys, settings, enrollment)
      return { failuresBefore: attempts.failures - 1, local: settings === null }
    } finally {
      wipe(...secrets)
      this.#dropPinKey()
    }
  }

  /** Puts a new access key in place of the one this device has. */
  async replaceAccessKey(accessKeyId: string, secretAccessKey: string): Promise<void> {
    const keys = this.#vault
    const enrollment = await this.env.store.load()
    if (!enrollment) throw new ObscuraError('not_enrolled')
    const { enrollmentId } = enrollment
    const before = await openSettings(keys, enrollmentId, enrollment.storage)
    if (!before) throw new ObscuraError('unexpected')
    const settings = { ...before, accessKeyId, secretAccessKey }
    const bucket = this.#bucket(settings, false)
    await explainFailure(async () => {
      const header = await readVaultHeader(bucket)
      if (!header || toBase64Url(header.vaultId) !== toBase64Url(keys.vaultId)) {
        throw new ObscuraError('vault_missing')
      }
      await checkAccess(bucket)
    })
    await this.#useStorage(settings, enrollment)
  }

  /**
   * Gives the vault on this device a storage. The items stay where they are until
   * they have been uploaded, like any other import.
   */
  async connectStorage(settings: StorageSettings): Promise<void> {
    await this.#sync()
    const present = this.#opened.url
    if (present) {
      // Another window was faster.
      if (present !== settings.url) throw new ObscuraError('conflict')
      return this.replaceAccessKey(settings.accessKeyId, settings.secretAccessKey)
    }
    const { store } = this.env
    const [enrollment, header] = await Promise.all([store.load(), store.localVault()])
    if (!enrollment || !header || !sameVault(header, this.#vault)) {
      throw new ObscuraError('not_enrolled')
    }
    const bucket = this.#bucket(settings, false)
    await explainFailure(async () => {
      await checkAccess(bucket)
      await writeVaultHeader(bucket, header)
    })
    await this.#useStorage(settings, enrollment)
  }

  async #useStorage(settings: StorageSettings, enrollment: Enrollment): Promise<void> {
    const keys = this.#vault
    const { enrollmentId } = enrollment
    const storage = await sealSettings(keys, enrollmentId, settings)
    // Another window may have replaced or destroyed the enrollment meanwhile.
    if (!(await this.env.store.replaceStorage(enrollmentId, storage))) {
      throw new ObscuraError('not_enrolled')
    }
    this.#start(keys, settings, enrollment)
  }

  /**
   * Another window may have given the vault a storage, or erased it, since this one
   * opened it. From here on this window knows.
   */
  async #sync(): Promise<void> {
    if (!this.#isLocal) return
    const { store } = this.env
    const vault = this.#vault
    const header = await store.localVault()
    if (header && sameVault(header, vault)) return
    const enrollment = await store.load()
    const settings =
      enrollment &&
      sameVault(enrollment, vault) &&
      (await openSettings(vault, enrollment.enrollmentId, enrollment.storage))
    if (!settings) throw new ObscuraError('not_enrolled')
    this.#start(vault, settings, enrollment)
  }

  // ── Library ────────────────────────────────────────────────────────────────

  get #opened() {
    if (!this.#session) throw new ObscuraError('locked')
    return this.#session
  }
  get #vault(): VaultKeys {
    return this.#opened.keys
  }
  get #folder(): VaultFolder {
    const { folder } = this.#opened
    if (!folder) throw new ObscuraError('unexpected', undefined, 'no storage')
    return folder
  }
  get #isLocal(): boolean {
    return this.#opened.folder === undefined
  }

  /** Counts what the vault takes up, and clears away what was left behind. */
  async vaultStatus(signal?: AbortSignal): Promise<VaultStatus> {
    await this.#sync()
    const { folder, capBytes, credentialSyncable } = this.#opened
    if (!folder) {
      const entries = await this.#sealedEntries()
      const checked = entries.flatMap(({ backedUpMs }) => backedUpMs ?? [])
      return {
        usedBytes: entries.reduce((sum, entry) => sum + sizeOf(entry), 0),
        backup: {
          left: entries.length - checked.length,
          lastMs: checked.length ? checked.reduce((a, b) => Math.max(a, b)) : null,
        },
        capBytes,
        credentialSyncable,
      }
    }
    await Promise.all(this.#tidying.values())
    const [{ bytes, ids }, records] = await Promise.all([
      folder.usage(signal),
      folder.records(signal),
    ])
    this.#used = Promise.resolve(bytes)
    for (const id of ids) {
      const revisions = records.get(id)
      if (revisions?.has(Revision.Deleted) || revisions?.has(Revision.Cancelled)) {
        void this.#tidy(id, revisions)
      }
    }
    return { usedBytes: bytes, capBytes, credentialSyncable }
  }

  async #checkRoom(needed: number, signal: AbortSignal): Promise<void> {
    const { capBytes } = this.#opened
    if (capBytes === null) return
    this.#used ??= this.#folder.usage(signal).then(({ bytes }) => bytes)
    this.#used.catch(() => {
      this.#used = undefined
    })
    if ((await this.#used) + needed > capBytes) throw new ObscuraError('storage_full')
  }

  /** Read once per unlock. Every later change goes through this one copy. */
  #remember(): Promise<VaultMemory> {
    this.#memory ??= VaultMemory.open(this.#vault, this.env.memory).catch((error) => {
      this.#memory = undefined
      throw error
    })
    return this.#memory
  }

  /** An item record, or undefined if this vault did not write it. */
  async #openItem(id: string, body: Bytes): Promise<StoredFile | undefined> {
    try {
      return readRecord(id, await openRecord(this.#vault, fromBase64Url(id), PUBLISHED, body))
    } catch {
      return undefined
    }
  }

  /** Whether the owner really made this statement. Anyone can claim it. */
  async #isProven(id: string, revision: Revision, signal?: AbortSignal): Promise<boolean> {
    const body = await this.#fetchRecord(id, revision, signal)
    if (!body) return false
    try {
      const plain = await openRecord(this.#vault, fromBase64Url(id), revision, body)
      return plain.length === 0
    } catch {
      return false
    }
  }

  async #fetchRecord(id: string, revision: Revision, signal?: AbortSignal) {
    try {
      return await this.#folder.getRecord(id, revision, signal)
    } catch (error) {
      if (isCode(error, 'not_found')) return undefined
      throw error
    }
  }

  /** Reads what is listed about a record, as far as it is authentic. */
  async #facts(
    id: string,
    revisions: Revisions,
    signal?: AbortSignal,
    cached?: Bytes,
  ): Promise<Facts> {
    if (revisions.has(Revision.Deleted) && (await this.#isProven(id, Revision.Deleted, signal))) {
      return { deleted: true, cancelled: false }
    }
    const facts: Facts = {
      deleted: false,
      cancelled:
        revisions.has(Revision.Cancelled) && (await this.#isProven(id, Revision.Cancelled, signal)),
    }
    const size = revisions.get(PUBLISHED)
    if (size === undefined) return facts
    // Records never change, so a copy of the right size is as good.
    const copy = cached?.length === size ? cached : undefined
    const body = copy ?? (await this.#fetchRecord(id, PUBLISHED, signal))
    if (!body) {
      // Listed a moment ago: another device may just have deleted it.
      const now = await this.#folder.revisions(id, signal)
      if (now.has(PUBLISHED)) return facts
      return this.#facts(id, now, signal)
    }
    const live = await this.#openItem(id, body)
    return live ? { ...facts, live, body } : facts
  }

  /** Records a statement of the owner that the storage cannot make up. */
  async #declare(id: string, revision: Revision): Promise<void> {
    const proof = await sealRecord(this.#vault, fromBase64Url(id), revision, new Uint8Array())
    await this.#folder.putRecord(id, revision, toBase64Url(proof))
  }

  /**
   * Removes what is left of an item, but only on proof that the owner deleted it
   * or gave it up. Interrupted, it goes on when the library is next loaded.
   */
  #tidy(id: string, revisions: Revisions): Promise<void> {
    const running = this.#tidying.get(id)
    if (running || !this.#mayRemove) return running ?? Promise.resolve()
    const task = this.#clear(id, revisions)
      .catch((error) => {
        // An access key that cannot delete. Deleted items then only stay hidden.
        if (isCode(error, 'storage_rejected')) this.#mayRemove = false
      })
      .finally(() => {
        this.#tidying.delete(id)
        this.#used = undefined
      })
    this.#tidying.set(id, task)
    return task
  }

  async #clear(id: string, revisions: Revisions): Promise<void> {
    const folder = this.#folder
    const deleted = revisions.has(Revision.Deleted) && (await this.#isProven(id, Revision.Deleted))
    if (!deleted) {
      if (!revisions.has(Revision.Cancelled)) return
      if (!(await this.#isProven(id, Revision.Cancelled))) return
      // This device has seen it published, so the storage hides something.
      if ((await this.#remember()).isLive(id)) return
      // Whoever publishes later sees the proof as well, and takes a new name.
      if ((await folder.revisions(id)).has(PUBLISHED)) return
    }
    await folder.removeParts(id)
    // Last, because they are what shows that something is left to do.
    if (deleted) await folder.removeRecord(id, PUBLISHED)
    await folder.removeRecord(id, Revision.Draft)
  }

  async #openDraft(recordId: string, draft: Bytes): Promise<StoredFile | undefined> {
    try {
      const id = fromBase64Url(recordId)
      const plain = await openRecord(this.#vault, id, Revision.Draft, draft)
      return readRecord(recordId, plain)
    } catch {
      return undefined
    }
  }

  /** Finds what this device has encrypted, also in an earlier session or tab. */
  async #loadLocal(): Promise<number> {
    let damaged = 0
    const vaultId = toBase64Url(this.#vault.vaultId)
    const before = [...this.#local.keys()]
    const entries = await this.env.outbox.entries()
    await this.#clearDeleted(entries.filter((entry) => entry.vaultId === vaultId))
    const there = new Set(entries.flatMap((entry) => (entry.deleted ? [] : entry.fileId)))
    // Another window has uploaded or discarded it.
    for (const fileId of before) {
      if (!there.has(fileId) && !this.#work.has(fileId)) this.#local.delete(fileId)
    }
    for (const entry of entries) {
      const { fileId, recordId, sealed, draft } = entry
      if (entry.vaultId !== vaultId || entry.deleted || this.#work.has(fileId)) continue
      const file = sealed
        ? await this.#openItem(recordId, fromBase64Url(sealed.record))
        : await this.#openDraft(recordId, fromBase64Url(draft))
      if (!file) {
        damaged++
        continue
      }
      this.#local.set(fileId, entry)
      this.#files.set(fileId, file)
    }
    return damaged
  }

  async library(signal?: AbortSignal): Promise<Library> {
    await this.#sync()
    const memory = await this.#remember()
    const { folder } = this.#opened
    // Both before the request: an import or deletion that ends while the answer
    // is on its way must not look like a trick of the storage.
    let damaged = await this.#loadLocal()
    // There are no proofs of what other windows did, only their notes. A deletion
    // is noted before the item goes.
    if (!folder) await memory.reload()
    const known = memory.snapshot()
    const localBefore = new Set(this.#local.keys())
    const vaultId = toBase64Url(this.#vault.vaultId)
    const [records, cached] = folder
      ? await Promise.all([
          folder.records(signal),
          this.env.records.load(vaultId).catch(() => new Map<string, Bytes>()),
        ])
      : [new Map<string, Revisions>(), new Map<string, Bytes>()]

    const facts = new Map<string, Facts>()
    const drafts = new Map<string, StoredFile>()
    // Names under which another device gave up an import that is still here.
    const former = new Set([...this.#local.values()].map(({ formerId }) => formerId))
    const ours = new Set([...this.#local.values()].map(({ recordId }) => recordId))
    let unreadable = 0
    const inspect = async ([id, revisions]: [string, Revisions]) => {
      if (known.deleted.has(id) && revisions.has(Revision.Deleted)) {
        facts.set(id, { deleted: true, cancelled: false })
        return
      }
      const found = await this.#facts(id, revisions, signal, cached.get(id))
      facts.set(id, found)
      const settled = found.live || found.deleted || found.cancelled || revisions.has(PUBLISHED)
      if (settled || !revisions.has(Revision.Draft) || ours.has(id) || former.has(id)) return
      // It was published before. This is not an unfinished import but a missing item.
      if (known.live.has(id)) return
      const draft = await this.#fetchRecord(id, Revision.Draft, signal)
      if (!draft) {
        // Another device has published it, or given it up, since it was listed.
        facts.set(id, await this.#facts(id, await this.#folder.revisions(id, signal), signal))
        return
      }
      const file = await this.#openDraft(id, draft)
      if (file) drafts.set(id, file)
    }
    await forEach(records, async (record) => {
      try {
        await inspect(record)
      } catch (error) {
        // One bad object must not hide all the others. Many mean an outage.
        const single = isCode(error, 'internal', 'storage_rejected', 'unexpected')
        if (!single || ++unreadable > MAX_UNREADABLE) throw error
        facts.set(record[0], { deleted: false, cancelled: false })
      }
    })

    const items = new Map<string, Item>()
    const returned: Remembered[] = []
    const explained = new Set<string>()
    const fresh = new Map<string, Bytes>()
    for (const [id, revisions] of records) {
      const { live, body, deleted, cancelled } = facts.get(id) as Facts
      const leftovers = revisions.has(Revision.Draft) || revisions.has(PUBLISHED)
      if ((deleted || (cancelled && !live)) && leftovers) void this.#tidy(id, revisions)
      if (deleted) {
        explained.add(id)
        memory.addDeleted(id)
      } else if (live && body) {
        explained.add(id)
        if (!cached.has(id)) fresh.set(id, body)
        const { item } = live
        if (known.deleted.has(id)) {
          returned.push({ id, name: item.name, createdMs: item.createdMs })
        } else if (!memory.isDeleted(id) && !former.has(id) && !(cancelled && ours.has(id))) {
          memory.addLive(item)
          this.#files.set(item.fileId, live)
          items.set(item.fileId, item)
        }
      } else if (
        !cancelled &&
        !drafts.has(id) &&
        !ours.has(id) &&
        !former.has(id) &&
        !known.live.has(id)
      ) {
        damaged++
      }
    }
    for (const [fileId, { recordId, sealed }] of this.#local) {
      if (!sealed) continue
      // It is here, so no storage can have lost it.
      explained.add(recordId)
      if (folder) continue
      // Noted like what a storage has, to notice if this browser loses it.
      const item = this.#files.get(fileId)?.item
      if (item) memory.addLive(item)
    }
    let missing = [...known.live.values()].filter(({ id }) => !explained.has(id))
    if (!folder && missing.length) {
      // Another window may have imported it since the first look.
      const now = new Set((await this.env.outbox.entries()).map(({ recordId }) => recordId))
      missing = missing.filter(({ id }) => !now.has(id))
    }
    this.#unexplained = [...missing, ...returned].map(({ id }) => id)
    await memory.save()
    const gone = [...cached.keys()].filter((id) => !facts.get(id)?.live)
    if (folder) await this.env.records.update(vaultId, fresh, gone).catch(() => {})
    this.#listed = folder && new Set(records.keys())

    const unfinished: UnfinishedImport[] = []
    for (const fileId of new Set([...localBefore, ...this.#local.keys()])) {
      const item = this.#files.get(fileId)?.item
      const entry = this.#local.get(fileId)
      if (!item || (items.has(fileId) && !entry?.sealed)) continue
      if (entry && !entry.sealed) {
        if (entry.restored && this.#work.has(fileId)) continue
        unfinished.push(describeUnfinished(item, entry.restored ? 'backup' : 'here'))
      } else {
        // Also if the storage lists it: only `upload` finds out whether it has all.
        items.set(fileId, { ...item, onlyHere: folder !== undefined && entry !== undefined })
      }
    }
    this.#elsewhere.clear()
    for (const [id, { item }] of drafts) {
      if (items.has(item.fileId) || this.#local.has(item.fileId)) continue
      this.#elsewhere.set(item.fileId, id)
      unfinished.push(describeUnfinished(item, 'elsewhere'))
    }
    return {
      local: !folder,
      items: [...items.values()],
      unfinished,
      damaged,
      missing,
      returned,
    }
  }

  /** A lock can come between a deletion and the clearing away. */
  async #clearDeleted(entries: OutboxEntry[]): Promise<void> {
    const deleted = entries.filter((entry) => entry.deleted)
    if (!deleted.length) return
    const memory = await this.#remember()
    for (const { recordId } of deleted) memory.addDeleted(recordId)
    await memory.save()
    for (const { fileId } of deleted) {
      if (this.#work.has(fileId)) continue
      await this.env.outbox.remove(fileId, (entry) => entry.deleted === true).catch(() => {})
    }
  }

  /** The user accepts what the storage lists as the state of the vault. */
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
    await this.#sync()
    const memory = await this.#remember()
    const { id } = this.#file(fileId).item
    // An import that no storage has ever heard of needs no proof there. Decided
    // together with the deletion: another window may be starting to upload it.
    const unheard = (entry: OutboxEntry) =>
      !entry.announced && !entry.formerId && !this.#mayBeListed(entry, id)
    if (!(await this.#markDeleted(fileId, unheard))) {
      await this.#sync()
      if (this.#isLocal) await this.#markDeleted(fileId, () => true)
      else await this.#deleteStored(fileId, id)
    }
    memory.addDeleted(id)
    await memory.save()
    // If this fails, the next look at the library goes on with it.
    await this.env.outbox.remove(fileId).catch(() => {})
    this.#forgetFile(fileId)
  }

  /** The one step that decides about a deletion on this device. */
  async #markDeleted(fileId: string, condition: (entry: OutboxEntry) => boolean) {
    const entry = await this.env.outbox.amend(fileId, (current) =>
      condition(current) ? { ...current, deleted: true } : current,
    )
    return entry?.deleted === true
  }

  /** Whether another device may have uploaded what is waiting here. */
  #mayBeListed({ kept, restored, recordId }: OutboxEntry, id: string): boolean {
    if (this.#isLocal || !(kept || restored)) return false
    return !this.#listed || this.#listed.has(id) || this.#listed.has(recordId)
  }

  async #deleteStored(fileId: string, id: string): Promise<void> {
    const entry = await this.#stored(fileId)
    for (const name of new Set([id, entry?.recordId ?? id, entry?.formerId ?? id])) {
      await this.#declare(name, Revision.Deleted)
      void this.#tidy(name, new Map([[Revision.Deleted, 0]]))
    }
    await this.env.outbox.remove(fileId)
  }

  /** Gives up an unfinished import. One that turns out to be finished is left alone. */
  async cancelImport(fileId: string): Promise<void> {
    await this.#stop(fileId)
    const entry = this.#local.get(fileId)
    // Its encryption may have ended at the last moment. If it ended in another
    // window, or the upload has begun, it is an item now and no longer an import.
    const unfinished = ({ sealed, announced }: OutboxEntry) =>
      !sealed || (entry?.sealed !== undefined && !announced)
    if (!(await this.env.outbox.remove(fileId, unfinished)) && (await this.#stored(fileId))) return
    const elsewhere = this.#elsewhere.get(fileId)
    if (!entry && elsewhere) await this.#cancelElsewhere(elsewhere)
    this.#forgetFile(fileId)
  }

  /**
   * The other device may be publishing the item right now. Whoever writes second
   * sees what the first one wrote: either this device leaves the item alone, or
   * the other one, which still has its copy, uploads it again under a new name.
   */
  async #cancelElsewhere(id: string): Promise<void> {
    if ((await this.#folder.revisions(id)).has(PUBLISHED)) return
    // Never taken back: someone may already be removing parts because of it, and
    // the publisher has to learn that.
    await this.#declare(id, Revision.Cancelled)
    const revisions = await this.#folder.revisions(id)
    if (!revisions.has(PUBLISHED)) void this.#tidy(id, revisions)
  }

  /** The entry as it is now. Another window may have changed or removed it. */
  async #stored(fileId: string): Promise<OutboxEntry | undefined> {
    const entries = await this.env.outbox.entries()
    return entries.find((entry) => entry.fileId === fileId && !entry.deleted)
  }

  #forgetFile(fileId: string): void {
    this.#files.delete(fileId)
    this.#sources.delete(fileId)
    this.#local.delete(fileId)
    this.#elsewhere.delete(fileId)
    this.#closeFile(fileId)
  }

  #closeFile(fileId: string): void {
    this.#open.get(fileId)?.then(
      (file) => file.close(),
      () => {},
    )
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
      draft: toBase64Url(await sealRecord(vault, recordId, Revision.Draft, record)),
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
    const record = await sealRecord(vault, fromBase64Url(item.id), PUBLISHED, plain)
    signal.throwIfAborted()
    const complete: OutboxEntry = {
      ...entry,
      sealed: { record: toBase64Url(record), parts },
      ...(this.#isLocal ? { kept: true } : {}),
    }
    await this.env.outbox.update(complete)
    const file = readRecord(item.id, plain)
    this.#files.set(fileId, file)
    this.#local.set(fileId, complete)
    this.#sources.delete(fileId)
    await this.#sync()
    const local = this.#isLocal
    if (local) await this.#noteLive(file.item)
    return { ...file.item, onlyHere: !local }
  }

  async #noteLive(item: Item): Promise<void> {
    const memory = await this.#remember()
    memory.addLive(item)
    await memory.save()
  }

  /**
   * Moves an encrypted import to the storage and removes the copy on this device
   * once the storage has all of it. Returns false if another device has deleted
   * the item in the meantime.
   */
  upload(fileId: string, signal?: AbortSignal): Promise<boolean> {
    return this.#during(fileId, signal, (active) =>
      this.env.outbox.claim(fileId, active, () => this.#upload(fileId, active)),
    )
  }

  async #upload(fileId: string, signal: AbortSignal): Promise<boolean> {
    await this.#sync()
    const folder = this.#folder
    const { outbox } = this.env
    const known = this.#local.get(fileId)
    const entry = await this.#stored(fileId)
    if (!entry && known) {
      // Another window was faster, with the upload or with a deletion.
      this.#local.delete(fileId)
      return (await this.#verdict(known.recordId, signal)) === 'stored'
    }
    if (!entry?.sealed) throw new ObscuraError('not_found')
    this.#local.set(fileId, entry)
    const size = sizeOf(entry as SealedEntry)
    if (!entry.announced) await this.#checkRoom(size, signal)
    const context = {
      folder,
      outbox,
      signal,
      verdict: () => this.#verdict(entry.recordId, signal),
      onProgress: (progress: UploadProgress) =>
        this.emit({ type: 'import', phase: 'uploading', fileId, ...progress }),
      hold: (bytes: number) => this.#gauge.add(bytes),
    }
    if (!entry.announced && (entry.kept || entry.restored)) await this.#meet(entry, signal)
    await this.#clearFormer(entry)
    let outcome = await upload(context, entry)
    while (outcome === 'cancelled') {
      await this.#rename(fileId, entry)
      await this.#clearFormer(entry)
      outcome = await upload(context, entry)
    }
    const stored = outcome === 'stored'
    this.#used = this.#used?.then((bytes) => bytes + (stored ? size : 0))
    const { item } = this.#file(fileId)
    const memory = await this.#remember()
    if (stored) memory.addLive(item)
    else memory.addDeleted(item.id)
    await memory.save()
    await outbox.remove(fileId, ({ recordId }) => recordId === entry.recordId)
    this.#local.delete(fileId)
    if (!stored) this.#forgetFile(fileId)
    return stored
  }

  /**
   * Before the storage first hears of an item that was kept on this device. Other
   * devices with the same vault may have uploaded it, or deleted it there.
   */
  async #meet(entry: OutboxEntry, signal: AbortSignal): Promise<void> {
    if (!this.#listed) await this.library(signal)
    const { fileId, recordId, sealed } = entry
    const verdict = await this.#verdict(recordId, signal)
    if (verdict === 'stored') return
    const other = this.#files.get(fileId)?.item.id
    if (sealed && other && other !== recordId) {
      const facts = await this.#facts(other, await this.#folder.revisions(other, signal), signal)
      if (facts.live && facts.body && !facts.deleted) {
        // The same file under a new name. Two of them would confuse everyone.
        const id = fromBase64Url(other)
        const plain = await openRecord(this.#vault, id, PUBLISHED, facts.body)
        entry.recordId = other
        entry.draft = toBase64Url(await sealRecord(this.#vault, id, Revision.Draft, plain))
        entry.sealed = { ...sealed, record: toBase64Url(facts.body) }
        await this.env.outbox.update(entry)
        this.#files.set(fileId, facts.live)
        return
      }
    }
    // That proof is final, but whoever deleted it did not know about this copy. It
    // may be the last one, so it stays and gets a new name.
    if (verdict === 'deleted') await this.#rename(fileId, entry)
  }

  async #verdict(id: string, signal: AbortSignal): Promise<Verdict> {
    const facts = await this.#facts(id, await this.#folder.revisions(id, signal), signal)
    if (facts.deleted) return 'deleted'
    if (facts.cancelled) return 'cancelled'
    return facts.live ? 'stored' : 'unknown'
  }

  /**
   * Another device gave up this import, but the encrypted copy is still here. It
   * goes on as a new item, because the old name may be cleared at any time.
   */
  async #rename(fileId: string, entry: OutboxEntry): Promise<void> {
    const vault = this.#vault
    const before = entry.recordId
    const fresh = randomBytes(16)
    if (!entry.sealed) throw new ObscuraError('unexpected')
    const body = fromBase64Url(entry.sealed.record)
    // The draft of a finished import says the same as its record.
    const plain = await openRecord(vault, fromBase64Url(before), PUBLISHED, body)
    const seal = async (revision: Revision) =>
      toBase64Url(await sealRecord(vault, fresh, revision, plain))
    entry.recordId = toBase64Url(fresh)
    entry.draft = await seal(Revision.Draft)
    entry.sealed = { ...entry.sealed, record: await seal(PUBLISHED) }
    // The backup knows it by its old name.
    delete entry.backedUpMs
    entry.announced = false
    entry.formerId = before
    // On this device first: with the old name deleted, the copy would go as well.
    await this.env.outbox.update(entry)
    this.#files.set(fileId, readRecord(entry.recordId, plain))
  }

  /** The item must not show up twice, under its old name and its new one. */
  async #clearFormer(entry: OutboxEntry): Promise<void> {
    const { formerId } = entry
    if (!formerId) return
    await this.#declare(formerId, Revision.Deleted)
    void this.#tidy(formerId, new Map([[Revision.Deleted, 0]]))
    delete entry.formerId
    await this.env.outbox.update(entry)
  }

  // ── Backup ─────────────────────────────────────────────────────────────────
  //
  // Only for a vault on this device. The files hold what a bucket would, so they
  // are copied as they are. A browser never learns whether a file was really
  // saved, so an item counts as backed up only once the saved file was checked.

  async #sealedEntries(): Promise<SealedEntry[]> {
    const vaultId = toBase64Url(this.#vault.vaultId)
    return (await this.env.outbox.entries())
      .filter(isSealed)
      .filter((entry) => entry.vaultId === vaultId && !entry.deleted)
  }

  async #localHeader(): Promise<VaultHeader> {
    await this.#sync()
    const header = this.#isLocal && (await this.env.store.localVault())
    // Another window has just added a storage.
    if (!header) throw new ObscuraError('conflict')
    return header
  }

  /** Reads every item first: a damaged one must not spoil the file later on. */
  async planBackup(
    everything: boolean,
    signal?: AbortSignal,
    onProgress?: (share: number) => void,
  ): Promise<BackupPlan> {
    const header = await this.#localHeader()
    const all = await this.#sealedEntries()
    const entries = all
      .filter(({ backedUpMs }) => everything || !backedUpMs)
      .toSorted((a, b) => a.addedMs - b.addedMs)
    const total = entries.reduce((sum, entry) => sum + sizeOf(entry), 0)
    const good: SealedEntry[] = []
    const damaged: string[] = []
    let done = 0
    for (const entry of entries) {
      const before = done
      try {
        for (const part of entry.sealed.parts) {
          signal?.throwIfAborted()
          await readPart(this.env.outbox.read, entry.fileId, part)
          done += part.size
          onProgress?.(done / total)
        }
        good.push(entry)
      } catch (error) {
        if (!isCode(error, 'local_copy_damaged')) throw error
        done = before + sizeOf(entry)
        const file = await this.#openItem(entry.recordId, fromBase64Url(entry.sealed.record))
        damaged.push(file?.item.name ?? '')
      }
    }
    const inAll = good.length + (all.length - entries.length)
    this.#volumes = planVolumes(good, inAll, header, new Date(), this.env.volumeBytes)
    return {
      files: this.#volumes.map(({ name, entries, size }) => ({
        name,
        items: entries.length,
        bytes: size,
      })),
      damaged,
    }
  }

  #volume(name: string): Volume {
    const volume = this.#volumes.find((candidate) => candidate.name === name)
    if (!volume) throw new ObscuraError('not_found')
    return volume
  }

  /** A planned file, for one that fits into memory. */
  async readBackupFile(name: string, signal?: AbortSignal): Promise<Blob> {
    const pieces: Blob[] = []
    const header = await this.#localHeader()
    const { read } = this.env.outbox
    for await (const piece of writeVolume(this.#volume(name), header, read, signal)) {
      pieces.push(new Blob([piece]))
    }
    return new Blob(pieces, { type: BACKUP_TYPE })
  }

  /** Registers a planned file for one download by the service worker. */
  async openBackupFile(name: string): Promise<string> {
    const volume = this.#volume(name)
    const header = await this.#localHeader()
    return this.#offerDownload(name, {
      size: volume.size,
      mime: BACKUP_TYPE,
      downloadName: name,
      pieces: (signal) => writeVolume(volume, header, this.env.outbox.read, signal),
    })
  }

  async #openBackup(files: Blob[]): Promise<Backup> {
    const backup = await readBackup(files)
    if (!sameVault(backup.header, this.#vault)) throw new ObscuraError('backup_foreign')
    return backup
  }

  /** Compares saved files with the vault, and notes what they hold completely. */
  async checkBackup(
    files: Blob[],
    signal?: AbortSignal,
    onProgress?: (share: number) => void,
  ): Promise<BackupCheck> {
    const { items, cutOff } = await this.#openBackup(files)
    const entries = await this.#sealedEntries()
    const backedUpMs = Date.now()
    const result: BackupCheck = { confirmed: 0, damaged: 0, missing: 0, gone: 0, left: 0, cutOff }
    for (const [at, { fileId, ...entry }] of entries.entries()) {
      signal?.throwIfAborted()
      const copies = items.get(entry.recordId) ?? []
      let same = false
      for (const copy of copies) same ||= await isSame(copy, entry.sealed, signal)
      if (same) {
        result.confirmed++
        // Another window may have changed the entry since it was read.
        await this.env.outbox.amend(fileId, (current) =>
          current.recordId === entry.recordId ? { ...current, backedUpMs } : current,
        )
      } else {
        result[copies.length ? 'damaged' : 'missing']++
        if (!entry.backedUpMs) result.left++
      }
      onProgress?.((at + 1) / entries.length)
    }
    result.gone = items.size - result.confirmed - result.damaged
    return result
  }

  /**
   * Adds the items of a backup that this vault lacks. Each is decrypted once from
   * its first byte to its last before it counts. In a vault with a storage, they
   * are uploaded afterwards like any other import.
   */
  async restoreBackup(
    files: Blob[],
    withDeleted: boolean,
    signal?: AbortSignal,
    onProgress?: (share: number) => void,
  ): Promise<RestoreResult> {
    const { items, cutOff, filesMissing, total } = await this.#openBackup(files)
    const before = (await this.library(signal)).items
    const there = new Set(before.map(({ fileId }) => fileId))
    const counts = { restored: 0, repaired: 0, present: 0, deleted: 0, damaged: 0 }
    let done = 0
    for (const [id, copies] of items) {
      let outcome: RestoreOutcome = 'damaged'
      for (const copy of copies) {
        signal?.throwIfAborted()
        outcome = await this.#restoreCopy(id, copy, there, withDeleted, signal)
        if (outcome !== 'damaged') break
      }
      counts[outcome]++
      onProgress?.(++done / items.size)
    }
    const seen = new Set([...items.keys(), ...before.map(({ id }) => id)])
    return { ...counts, cutOff, filesMissing, lacking: Math.max(0, total - seen.size) }
  }

  async #restoreCopy(
    id: string,
    copy: BackupItem,
    there: ReadonlySet<string>,
    withDeleted: boolean,
    signal?: AbortSignal,
  ): Promise<RestoreOutcome> {
    const body = copy.record && (await bytesOf(copy.record))
    const file = body && (await this.#openItem(id, body))
    if (!file) return 'damaged'
    const { fileId } = file.item
    if (this.#work.has(fileId)) return 'present'
    const wasDeleted = (await this.#remember()).isDeleted(id)
    if (wasDeleted && !withDeleted && !there.has(fileId)) return 'deleted'
    const run = async (active: AbortSignal): Promise<RestoreOutcome> => {
      const entry = await this.#stored(fileId)
      if (entry?.sealed) return this.#repair(entry as SealedEntry, file, body, copy, active)
      const known = !entry && there.has(fileId)
      if (known && (this.#isLocal || (await this.#isStored(fileId, copy, active)))) return 'present'
      const whole = await this.#restoreItem(file, body, copy, wasDeleted, active)
      if (!whole) return 'damaged'
      // The upload puts back what the storage has lost.
      return known ? 'repaired' : 'restored'
    }
    // Another window may be restoring the same backup.
    return this.#during(fileId, signal, (active) =>
      this.env.outbox.claim(fileId, active, () => run(active)),
    )
  }

  /** Whether the storage has every part of an item. */
  async #isStored(fileId: string, { parts }: BackupItem, signal: AbortSignal): Promise<boolean> {
    const there = await this.#folder.parts(this.#file(fileId).item.id, signal)
    return [...parts].every(([name, { size }]) => there.get(name) === size)
  }

  /** Puts back exactly what this device has lost or damaged. */
  async #repair(
    { fileId, recordId, sealed }: SealedEntry,
    file: StoredFile,
    body: Bytes,
    copy: BackupItem,
    signal: AbortSignal,
  ): Promise<RestoreOutcome> {
    const { read, write, amend } = this.env.outbox
    let outcome: RestoreOutcome = 'present'
    if (!(await this.#openItem(recordId, fromBase64Url(sealed.record)))) {
      if (file.item.id !== recordId) return 'damaged'
      const record = toBase64Url(body)
      const entry = await amend(fileId, (current) => ({
        ...current,
        sealed: { ...sealed, record },
      }))
      if (!entry || entry.deleted) return 'deleted'
      this.#files.set(fileId, file)
      this.#local.set(fileId, entry)
      outcome = 'repaired'
    }
    for (const part of sealed.parts) {
      signal.throwIfAborted()
      if (await isIntact(read, fileId, part)) continue
      const blob = copy.parts.get(part.name)
      if (!blob || !(await isPart(blob, part))) return 'damaged'
      await write(fileId, part.name, await bytesOf(blob))
      // Read back, so that this proves the copy that stays.
      await readPart(read, fileId, part)
      outcome = 'repaired'
    }
    return outcome
  }

  /** Returns false, and leaves nothing behind, unless the item is flawless. */
  async #restoreItem(
    file: StoredFile,
    body: Bytes,
    item: BackupItem,
    wasDeleted: boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    const { outbox } = this.env
    const vault = this.#vault
    const { context } = file
    const { id, fileId, hasThumbnail } = file.item
    const names: PartName[] = [...Array(context.chunkCount).keys()]
    if (hasThumbnail) names.push('thumbnail')
    names.push('manifest')
    const blobs = names.flatMap((name) => item.parts.get(name) ?? [])
    if (blobs.length !== names.length) return false
    const needed = blobs.reduce((sum, { size }) => sum + size, 0)
    if ((await outbox.freeBytes()) < needed) throw new ObscuraError('device_full')

    const plain = await openRecord(vault, fromBase64Url(id), PUBLISHED, body)
    const draft = await sealRecord(vault, fromBase64Url(id), Revision.Draft, plain)
    const entry: OutboxEntry = {
      vaultId: toBase64Url(vault.vaultId),
      fileId,
      recordId: id,
      addedMs: Date.now(),
      chunkCount: context.chunkCount,
      partBytes: context.paddedLength(context.chunkLength(0)) + OVERHEAD,
      draft: toBase64Url(draft),
      restored: true,
      ...(this.#isLocal ? { kept: true } : {}),
    }
    // Half of it may be here already, from an attempt that was cut short.
    const half = ({ sealed, deleted }: OutboxEntry) => !sealed || deleted === true
    await outbox.remove(fileId, half)
    await outbox.add(entry)
    this.#files.set(fileId, file)
    this.#local.set(fileId, entry)
    const parts: SealedPart[] = []
    try {
      for (const [at, name] of names.entries()) {
        signal.throwIfAborted()
        const object = await bytesOf(blobs[at] as Blob)
        await outbox.write(fileId, name, object)
        const checksum = toBase64Url(await sha256(object))
        parts.push({ name, size: object.length, checksum })
      }
      // Read back from this device, so that this proves the copy that stays, and
      // not what an open viewer still holds.
      this.#closeFile(fileId)
      await this.verifyFile(fileId, signal)
      if (hasThumbnail) await this.thumbnail(fileId, signal)
      signal.throwIfAborted()
    } catch (error) {
      await outbox.remove(fileId, half)
      this.#forgetFile(fileId)
      if (isCode(error, 'integrity', 'local_copy_damaged')) return false
      throw error
    }
    const complete: SealedEntry = {
      ...entry,
      sealed: { record: toBase64Url(body), parts },
      backedUpMs: Date.now(),
    }
    // A proof of its deletion may exist, and stays true. So it gets a new name.
    if (wasDeleted) {
      await this.#rename(fileId, complete)
      delete complete.formerId
    }
    await outbox.update(complete)
    this.#local.set(fileId, complete)
    if (this.#isLocal) await this.#noteLive(this.#file(fileId).item)
    return true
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

  /** An encrypted part, from this device while it is here, else from the storage. */
  async #part(fileId: string, name: PartName, signal?: AbortSignal): Promise<Bytes> {
    const local = this.#local.has(fileId)
      ? await this.env.outbox.read(fileId, name).catch(() => undefined)
      : undefined
    // Another window may have moved it to a storage meanwhile.
    if (!local) await this.#sync()
    if (!local && this.#isLocal) throw new ObscuraError('local_copy_damaged')
    return local ?? this.#folder.getPart(this.#file(fileId).item.id, name, signal)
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
    const streaming = new Set([...this.#streams.values()].map((stream) => stream.fileId))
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
    const file = await this.#openFile(fileId)
    if (purpose === 'export') {
      const { mime, name: downloadName, size } = item
      const pieces = (signal: AbortSignal) => exportPieces(file, signal)
      return this.#offerDownload(fileId, { size, mime, downloadName, pieces })
    }
    const token = toBase64Url(randomBytes(16))
    const { durationMs, mime } = item
    this.#streams.set(token, { fileId, file, mime: playableType(mime), durationMs })
    return token
  }

  #offerDownload(fileId: string, download: Omit<Download, 'fileId' | 'onExported'>): string {
    const token = toBase64Url(randomBytes(16))
    this.#streams.set(token, {
      ...download,
      fileId,
      onExported: (outcome) => {
        // One request is one copy. A second one gets nothing.
        this.#streams.delete(token)
        this.emit({ type: 'export', fileId, token, outcome })
      },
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

const PUBLISHED = Revision.Published
const BACKUP_TYPE = 'application/x-tar'

const sameVault = (a: { vaultId: Bytes }, b: { vaultId: Bytes }) =>
  toBase64Url(a.vaultId) === toBase64Url(b.vaultId)

const sizeOf = ({ sealed }: SealedEntry) => sealed.parts.reduce((sum, { size }) => sum + size, 0)

async function isPart(blob: Blob, { size, checksum }: SealedPart): Promise<boolean> {
  return blob.size === size && toBase64Url(await sha256(await bytesOf(blob))) === checksum
}

const isIntact = (read: Outbox['read'], fileId: string, part: SealedPart): Promise<boolean> =>
  readPart(read, fileId, part).then(
    () => true,
    () => false,
  )

/** Whether a backup holds exactly the bytes that were encrypted on this device. */
async function isSame(copy: BackupItem, sealed: SealedEntry['sealed'], signal?: AbortSignal) {
  if (!copy.record || toBase64Url(await bytesOf(copy.record)) !== sealed.record) return false
  for (const part of sealed.parts) {
    signal?.throwIfAborted()
    const blob = copy.parts.get(part.name)
    if (!blob || !(await isPart(blob, part))) return false
  }
  return true
}

const newDraft = (settings: StorageSettings | null, vaultId: Bytes, vaultKey: Bytes): Draft => ({
  settings,
  vaultId,
  vaultKey,
  enrollmentId: randomBytes(16),
  salt: randomBytes(32),
  prfSalt: randomBytes(32),
})

/** A browser does not say why a request failed. Online, it is rarely the network. */
async function explainFailure<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (isCode(error, 'offline') && navigator.onLine !== false) {
      throw new ObscuraError('storage_unreachable')
    }
    throw error
  }
}

async function sealSettings(
  keys: VaultKeys,
  enrollmentId: Bytes,
  settings: StorageSettings | null,
) {
  const plain = utf8(JSON.stringify(settings))
  try {
    return await sealAccess(keys, enrollmentId, plain)
  } finally {
    wipe(plain)
  }
}

async function openSettings(keys: VaultKeys, enrollmentId: Bytes, sealed: Bytes) {
  const plain = await openAccess(keys, enrollmentId, sealed)
  try {
    return JSON.parse(new TextDecoder().decode(plain)) as StorageSettings | null
  } finally {
    wipe(plain)
  }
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
