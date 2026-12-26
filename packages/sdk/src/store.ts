// What this browser keeps between visits: one enrollment and an encrypted
// memory of the vault. None of it is plaintext vault data, and all of it
// together cannot open the vault.
import type { Bytes } from './bytes'
import { type Schema, transact } from './database'
import type { MemoryStore } from './memory'

export interface KdfParams {
  memoryKib: number
  passes: number
  lanes: number
}

export interface Enrollment {
  /** 2 since the PIN proof depends on the passkey. */
  schema: 2
  vaultId: Bytes
  enrollmentId: Bytes
  credentialId: Bytes
  /** Argon2id and HKDF salt. */
  salt: Bytes
  /** Input to the passkey's PRF. */
  prfSalt: Bytes
  /** Non-extractable HMAC key. */
  deviceKey: CryptoKey
  wrappedVaultKey: Bytes
  kdf: KdfParams
  /**
   * Set until the server has confirmed this enrollment. If it never heard of
   * it, the previous one is still the valid one.
   */
  unconfirmed?: { previous: Enrollment | undefined }
}

export interface EnrollmentStore {
  load(): Promise<Enrollment | undefined>
  save(enrollment: Enrollment): Promise<void>
  clear(): Promise<void>
}

const SCHEMA: Schema = { name: 'obscura', version: 2, stores: ['enrollment', 'memory'] }
const KEY = 'current'

export const indexedDbStore: EnrollmentStore = {
  load: async () => {
    const stored = await transact<Enrollment | undefined>(
      SCHEMA,
      'enrollment',
      'readonly',
      (store) => store.get(KEY),
    )
    // An older draft would only burn PIN attempts. The recovery phrase works.
    return stored?.schema === 2 ? stored : undefined
  },
  save: async (enrollment) => {
    await transact(SCHEMA, 'enrollment', 'readwrite', (store) => store.put(enrollment, KEY))
  },
  clear: async () => {
    await transact(SCHEMA, 'enrollment', 'readwrite', (store) => store.delete(KEY))
  },
}

export const indexedDbMemory: MemoryStore = {
  load: (vaultId) =>
    transact<Bytes | undefined>(SCHEMA, 'memory', 'readonly', (store) => store.get(vaultId)),
  save: async (vaultId, memory) => {
    await transact(SCHEMA, 'memory', 'readwrite', (store) => store.put(memory, vaultId))
  },
}
