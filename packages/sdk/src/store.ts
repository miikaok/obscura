// What this browser keeps between visits: one enrollment. None of it is
// plaintext vault data, and all of it together cannot open the vault.
import type { Bytes } from './bytes'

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

const DATABASE = 'obscura'
const STORE = 'enrollment'
const KEY = 'current'

export const indexedDbStore: EnrollmentStore = {
  load: async () => {
    const stored: Enrollment | undefined = await withStore('readonly', (store) => store.get(KEY))
    // An older draft would only burn PIN attempts. The recovery phrase works.
    return stored?.schema === 2 ? stored : undefined
  },
  save: async (enrollment) => {
    await withStore('readwrite', (store) => store.put(enrollment, KEY))
  },
  clear: async () => {
    await withStore('readwrite', (store) => store.delete(KEY))
  },
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(DATABASE, 1)
    open.onupgradeneeded = () => open.result.createObjectStore(STORE)
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
    open.onblocked = () => reject(new DOMException('Database is blocked', 'InvalidStateError'))
  })
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(STORE, mode, { durability: 'strict' })
      const request = run(transaction.objectStore(STORE))
      transaction.oncomplete = () => resolve(request.result)
      transaction.onabort = () => reject(transaction.error)
      transaction.onerror = () => reject(transaction.error)
    })
  } finally {
    database.close()
  }
}
