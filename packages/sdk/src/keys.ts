// Key lifecycle. Every long-lived key is a non-extractable CryptoKey; raw bytes
// exist only while a key is created, wrapped or recovered, and are wiped after.
import { type Bytes, concat, randomBytes, sha256, utf8, wipe } from './bytes'
import { core, type FileContext, Kind } from './core'
import { ObscuraError } from './errors'

const subtle = crypto.subtle
export const NONCE_LENGTH = 12
export const HEADER_LENGTH = 20
export const OVERHEAD = 36

// Order of KeyLabel::ALL in the Rust core. The test vectors check it.
const LABELS = [
  'fileChunk',
  'fileManifest',
  'fileThumbnail',
  'fileNonce',
  'vaultRecord',
  'vaultFileWrap',
  'recoveryId',
  'recoveryWrap',
  'pinBinding',
  'deviceWrap',
  'vaultMemory',
  'vaultStorage',
] as const
export type Label = (typeof LABELS)[number]

export const label = (name: Label): Bytes => utf8(core.keyLabels()[LABELS.indexOf(name)] as string)

/** Imports secret bytes as an HKDF key that cannot be exported again. */
export const importSecret = (secret: BufferSource): Promise<CryptoKey> =>
  subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey', 'deriveBits'])

const hkdf = (name: Label, salt: BufferSource): HkdfParams => ({
  name: 'HKDF',
  hash: 'SHA-256',
  salt,
  info: label(name),
})

const deriveAes = (secret: CryptoKey, name: Label, salt: BufferSource, usages: KeyUsage[]) =>
  subtle.deriveKey(hkdf(name, salt), secret, { name: 'AES-GCM', length: 256 }, false, usages)

async function deriveBytes(secret: CryptoKey, name: Label, salt: BufferSource, length: number) {
  return new Uint8Array(await subtle.deriveBits(hkdf(name, salt), secret, length * 8))
}

const gcm = (iv: BufferSource, additionalData: BufferSource): AesGcmParams => ({
  name: 'AES-GCM',
  iv,
  additionalData,
  tagLength: 128,
})

/** Encrypts under a random nonce. For keys that seal many unrelated objects. */
async function sealRandom(key: CryptoKey, kind: Kind, aad: Uint8Array, plaintext: BufferSource) {
  const nonce = randomBytes(NONCE_LENGTH)
  const sealed = await subtle.encrypt(gcm(nonce, aad as Bytes), key, plaintext)
  return concat(core.envelopeHeader(kind, nonce), new Uint8Array(sealed))
}

function openHeader(object: Uint8Array, kind: Kind): { nonce: Bytes; body: Bytes } {
  // Only the header crosses into WASM, never the ciphertext.
  const nonce = core.envelopeNonce(object.subarray(0, OVERHEAD), kind) as Bytes
  return { nonce, body: object.subarray(HEADER_LENGTH) as Bytes }
}

export async function openObject(
  key: CryptoKey,
  kind: Kind,
  aad: Uint8Array,
  object: Uint8Array,
): Promise<Bytes> {
  try {
    const { nonce, body } = openHeader(object, kind)
    return new Uint8Array(await subtle.decrypt(gcm(nonce, aad as Bytes), key, body))
  } catch (error) {
    throw new ObscuraError('integrity', undefined, error instanceof Error ? error.message : '')
  }
}

// ── Vault keys ───────────────────────────────────────────────────────────────

export interface VaultKeys {
  vaultId: Bytes
  record: CryptoKey
  fileWrap: CryptoKey
  /** For what this device remembers about the vault. */
  memory: CryptoKey
  /** For the storage credentials of this device. */
  storage: CryptoKey
}

export async function deriveVaultKeys(vaultKey: CryptoKey, vaultId: Bytes): Promise<VaultKeys> {
  const [record, fileWrap, memory, storage] = await Promise.all([
    deriveAes(vaultKey, 'vaultRecord', vaultId, ['encrypt', 'decrypt']),
    deriveAes(vaultKey, 'vaultFileWrap', vaultId, ['encrypt', 'unwrapKey']),
    deriveAes(vaultKey, 'vaultMemory', vaultId, ['encrypt', 'decrypt']),
    deriveAes(vaultKey, 'vaultStorage', vaultId, ['encrypt', 'decrypt']),
  ])
  return { vaultId, record, fileWrap, memory, storage }
}

export const sealRecord = (keys: VaultKeys, id: Uint8Array, revision: number, record: Uint8Array) =>
  sealRandom(keys.record, Kind.Record, core.recordAad(keys.vaultId, id, revision), record as Bytes)

export const openRecord = (keys: VaultKeys, id: Uint8Array, revision: number, object: Uint8Array) =>
  openObject(keys.record, Kind.Record, core.recordAad(keys.vaultId, id, revision), object)

export const sealMemory = (keys: VaultKeys, memory: Uint8Array) =>
  sealRandom(keys.memory, Kind.DeviceMemory, core.deviceMemoryAad(keys.vaultId), memory as Bytes)

export const openMemory = (keys: VaultKeys, object: Uint8Array) =>
  openObject(keys.memory, Kind.DeviceMemory, core.deviceMemoryAad(keys.vaultId), object)

export const sealAccess = (keys: VaultKeys, enrollmentId: Uint8Array, access: Uint8Array) => {
  const aad = core.storageAccessAad(keys.vaultId, enrollmentId)
  return sealRandom(keys.storage, Kind.StorageAccess, aad, access as Bytes)
}

export const openAccess = (keys: VaultKeys, enrollmentId: Uint8Array, object: Uint8Array) => {
  const aad = core.storageAccessAad(keys.vaultId, enrollmentId)
  return openObject(keys.storage, Kind.StorageAccess, aad, object)
}

// ── File keys ────────────────────────────────────────────────────────────────

export interface FileKeys {
  chunk: CryptoKey
  manifest: CryptoKey
  thumbnail: CryptoKey
  nonce: CryptoKey
}

export async function deriveFileKeys(fileKey: CryptoKey, context: FileContext): Promise<FileKeys> {
  const salt = context.keySalt() as Bytes
  const usages: KeyUsage[] = ['encrypt', 'decrypt']
  const [chunk, manifest, thumbnail, nonce] = await Promise.all([
    deriveAes(fileKey, 'fileChunk', salt, usages),
    deriveAes(fileKey, 'fileManifest', salt, usages),
    deriveAes(fileKey, 'fileThumbnail', salt, usages),
    subtle.deriveKey(
      hkdf('fileNonce', salt),
      fileKey,
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign'],
    ),
  ])
  return { chunk, manifest, thumbnail, nonce }
}

/** Creates a fresh random file key and wraps it for storage in the record. */
export async function createFileKey(
  vault: VaultKeys,
  fileId: Uint8Array,
  version: number,
  context: FileContext,
): Promise<{ keys: FileKeys; wrapped: Bytes }> {
  const raw = randomBytes(32)
  try {
    const aad = core.wrappedFileKeyAad(vault.vaultId, fileId, version)
    const [wrapped, key] = await Promise.all([
      sealRandom(vault.fileWrap, Kind.WrappedFileKey, aad, raw),
      importSecret(raw),
    ])
    return { keys: await deriveFileKeys(key, context), wrapped }
  } finally {
    wipe(raw)
  }
}

/** Unwraps a file key straight into a CryptoKey; raw bytes never reach script. */
export async function openFileKey(
  vault: VaultKeys,
  wrapped: Uint8Array,
  fileId: Uint8Array,
  version: number,
  context: FileContext,
): Promise<FileKeys> {
  const aad = core.wrappedFileKeyAad(vault.vaultId, fileId, version) as Bytes
  const key = await unwrapSecret(vault.fileWrap, Kind.WrappedFileKey, aad, wrapped, 'integrity')
  return deriveFileKeys(key, context)
}

async function unwrapSecret(
  key: CryptoKey,
  kind: Kind,
  aad: Uint8Array,
  wrapped: Uint8Array,
  failure: 'integrity' | 'unwrap_failed',
): Promise<CryptoKey> {
  try {
    const { nonce, body } = openHeader(wrapped, kind)
    return await subtle.unwrapKey('raw', body, key, gcm(nonce, aad as Bytes), 'HKDF', false, [
      'deriveKey',
      'deriveBits',
    ])
  } catch {
    throw new ObscuraError(failure)
  }
}

/**
 * Seals one object of a file. The nonce is an HMAC over the object's identity
 * and the digest of the exact plaintext, so repeating an import reproduces the
 * same ciphertext and new content can never meet an old nonce.
 */
export async function sealFileObject(
  keys: FileKeys,
  context: FileContext,
  kind: Kind,
  index: number,
  frame: Bytes,
): Promise<Bytes> {
  const input = context.nonceInput(kind, index, await sha256(frame)) as Bytes
  const mac = new Uint8Array(await subtle.sign('HMAC', keys.nonce, input))
  const nonce = mac.slice(0, NONCE_LENGTH)
  const aad = context.aad(kind, index) as Bytes
  const sealed = new Uint8Array(await subtle.encrypt(gcm(nonce, aad), keyFor(keys, kind), frame))
  const object = new Uint8Array(HEADER_LENGTH + sealed.length)
  object.set(core.envelopeHeader(kind, nonce))
  object.set(sealed, HEADER_LENGTH)
  return object
}

export const openFileObject = (
  keys: FileKeys,
  context: FileContext,
  kind: Kind,
  index: number,
  object: Uint8Array,
) => openObject(keyFor(keys, kind), kind, context.aad(kind, index), object)

function keyFor(keys: FileKeys, kind: Kind): CryptoKey {
  if (kind === Kind.Chunk) return keys.chunk
  return kind === Kind.Manifest ? keys.manifest : keys.thumbnail
}

// ── Device unlock ────────────────────────────────────────────────────────────

/** Non-extractable key that lives in this browser's IndexedDB. */
export const createDeviceKey = () =>
  subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign'])

export interface UnlockFactors {
  /** Argon2id output for the PIN. */
  pinKey: Bytes
  deviceKey: CryptoKey
  /** PRF output of the passkey. */
  prf: Bytes
}

/**
 * Combines all factors. The PIN counts only together with the device key and
 * the passkey. The passkey contributes 256 bits that no storage ever holds, so
 * a copy of the browser's database and of the bucket has nothing to test PINs
 * with.
 */
export async function deviceWrapKey(
  { pinKey, deviceKey, prf }: UnlockFactors,
  { enrollmentId, salt }: { enrollmentId: Bytes; salt: Bytes },
): Promise<CryptoKey> {
  if (pinKey.length !== 32 || prf.length !== 32) throw new ObscuraError('unwrap_failed')
  const message = concat(label('pinBinding'), enrollmentId, pinKey)
  const boundPin = new Uint8Array(await subtle.sign('HMAC', deviceKey, message))
  const material = concat(boundPin, prf)
  try {
    return await deriveAes(await importSecret(material), 'deviceWrap', salt, [
      'encrypt',
      'unwrapKey',
    ])
  } finally {
    wipe(message, boundPin, material)
  }
}

export const wrapVaultKeyForDevice = (
  key: CryptoKey,
  vaultId: Uint8Array,
  enrollmentId: Uint8Array,
  vaultKey: Bytes,
) => {
  const kind = Kind.WrappedVaultKeyDevice
  return sealRandom(key, kind, core.vaultKeyAad(kind, vaultId, enrollmentId), vaultKey)
}

export const unwrapVaultKeyForDevice = (
  key: CryptoKey,
  vaultId: Uint8Array,
  enrollmentId: Uint8Array,
  wrapped: Uint8Array,
) => {
  const kind = Kind.WrappedVaultKeyDevice
  const aad = core.vaultKeyAad(kind, vaultId, enrollmentId)
  return unwrapSecret(key, kind, aad, wrapped, 'unwrap_failed')
}

// ── Recovery ─────────────────────────────────────────────────────────────────

export interface RecoveryKeys {
  id: Bytes
  wrap: CryptoKey
}

/** The secret has 256 bits of entropy, so no password stretching is involved. */
export async function deriveRecoveryKeys(secret: Bytes): Promise<RecoveryKeys> {
  const key = await importSecret(secret)
  const salt = new Uint8Array()
  const [id, wrap] = await Promise.all([
    deriveBytes(key, 'recoveryId', salt, 16),
    deriveAes(key, 'recoveryWrap', salt, ['encrypt', 'decrypt']),
  ])
  return { id, wrap }
}

export const wrapVaultKeyForRecovery = (
  keys: RecoveryKeys,
  vaultId: Uint8Array,
  vaultKey: Bytes,
) => {
  const kind = Kind.WrappedVaultKeyRecovery
  return sealRandom(keys.wrap, kind, core.vaultKeyAad(kind, vaultId, keys.id), vaultKey)
}

/** Returns raw bytes, because recovery must wrap the key again for the new device. */
export const unwrapVaultKeyForRecovery = (
  keys: RecoveryKeys,
  vaultId: Uint8Array,
  wrapped: Uint8Array,
) => {
  const kind = Kind.WrappedVaultKeyRecovery
  return openObject(keys.wrap, kind, core.vaultKeyAad(kind, vaultId, keys.id), wrapped)
}
