// What this browser keeps between visits: one enrollment, the PIN attempts, an
// encrypted memory of the vault and copies of its encrypted records. None of it
// is plaintext vault data, and all of it together cannot open the vault.
import { type Admission, type Attempts, admit } from './attempts'
import { type Bytes, toHex } from './bytes'
import { type Schema, transact } from './database'
import { ObscuraError } from './errors'
import type { VaultHeader } from './layout'
import type { MemoryStore } from './memory'

export interface KdfParams {
  memoryKib: number
  passes: number
  lanes: number
}

export interface Enrollment {
  /** 3 since the vault opens without a server. */
  schema: 3
  vaultId: Bytes
  enrollmentId: Bytes
  credentialId: Bytes
  /** Whether the passkey may sync to other devices of its owner. */
  syncable: boolean
  /** Argon2id and HKDF salt. */
  salt: Bytes
  /** Input to the passkey's PRF. */
  prfSalt: Bytes
  /** Non-extractable HMAC key. */
  deviceKey: CryptoKey
  wrappedVaultKey: Bytes
  /** Address and key of the storage, or that there is none, sealed under the vault key. */
  storage: Bytes
  kdf: KdfParams
}

export interface EnrollmentStore {
  load(): Promise<Enrollment | undefined>
  /**
   * Replaces the enrollment. A new one starts without failed attempts. The header
   * comes with it if the vault is kept on this device. Fails with `device_in_use`
   * rather than take the place of another vault that this device keeps.
   */
  save(enrollment: Enrollment, header?: VaultHeader): Promise<void>
  /**
   * How the vault on this device introduces itself. Stays when the enrollment is
   * gone, because the recovery phrase needs it. Undefined if there is none.
   */
  localVault(): Promise<VaultHeader | undefined>
  /** Forgets the vault on this device, together with its enrollment. */
  eraseLocalVault(): Promise<void>
  /**
   * Changes only the sealed storage key, and only of this enrollment. From then
   * on the storage has the header, so the one on this device goes.
   */
  replaceStorage(enrollmentId: Bytes, storage: Bytes): Promise<boolean>
  clear(): Promise<void>
  /** Counts an attempt, in one step with reading how many there were. */
  countAttempt(now: number): Promise<Admission>
  resetAttempts(): Promise<void>
}

/** Copies of sealed records. Losing them only costs time. */
export interface RecordCache {
  load(vaultId: string): Promise<Map<string, Bytes>>
  update(vaultId: string, added: Map<string, Bytes>, dropped: string[]): Promise<void>
}

const SCHEMA: Schema = {
  name: 'obscura',
  version: 3,
  stores: ['enrollment', 'memory', 'records'],
}
const KEY = 'current'
const ATTEMPTS = 'attempts'
const HEADER = 'header'

const sameId = (a: Bytes | undefined, b: Bytes) => a !== undefined && toHex(a) === toHex(b)

/** Once a vault is in a storage, this device no longer keeps it on its own. */
function dropHeader(store: IDBObjectStore, vaultId: Bytes): void {
  const header: IDBRequest<VaultHeader | undefined> = store.get(HEADER)
  header.onsuccess = () => {
    if (sameId(header.result?.vaultId, vaultId)) store.delete(HEADER)
  }
}

export const indexedDbStore: EnrollmentStore = {
  load: async () => {
    const stored = await transact<Enrollment | undefined>(
      SCHEMA,
      'enrollment',
      'readonly',
      (store) => store.get(KEY),
    )
    // Older drafts needed a server that is gone.
    return stored?.schema === 3 ? stored : undefined
  },
  save: async (enrollment, header) => {
    let taken = false
    await transact(SCHEMA, 'enrollment', 'readwrite', (store) => {
      const before: IDBRequest<VaultHeader | undefined> = store.get(HEADER)
      before.onsuccess = () => {
        // Without its header, nothing could open the other vault again.
        taken = before.result !== undefined && !sameId(before.result.vaultId, enrollment.vaultId)
        if (taken) return
        store.delete(ATTEMPTS)
        if (header) store.put(header, HEADER)
        else store.delete(HEADER)
        store.put(enrollment, KEY)
      }
      return before
    })
    if (taken) throw new ObscuraError('device_in_use')
  },
  localVault: () =>
    transact<VaultHeader | undefined>(SCHEMA, 'enrollment', 'readonly', (store) =>
      store.get(HEADER),
    ),
  eraseLocalVault: async () => {
    await transact(SCHEMA, 'enrollment', 'readwrite', (store) => {
      const header: IDBRequest<VaultHeader | undefined> = store.get(HEADER)
      header.onsuccess = () => {
        const current: IDBRequest<Enrollment | undefined> = store.get(KEY)
        current.onsuccess = () => {
          if (!header.result || !sameId(current.result?.vaultId, header.result.vaultId)) return
          store.delete(ATTEMPTS)
          store.delete(KEY)
        }
        store.delete(HEADER)
      }
      return header
    })
  },
  replaceStorage: async (enrollmentId, storage) => {
    let replaced = false
    await transact(SCHEMA, 'enrollment', 'readwrite', (store) => {
      const current: IDBRequest<Enrollment | undefined> = store.get(KEY)
      current.onsuccess = () => {
        const enrollment = current.result
        if (!enrollment || !sameId(enrollment.enrollmentId, enrollmentId)) return
        replaced = true
        dropHeader(store, enrollment.vaultId)
        store.put({ ...enrollment, storage }, KEY)
      }
      return current
    })
    return replaced
  },
  clear: async () => {
    await transact(SCHEMA, 'enrollment', 'readwrite', (store) => {
      store.delete(ATTEMPTS)
      return store.delete(KEY)
    })
  },
  countAttempt: async (now) => {
    let admission: Admission | undefined
    await transact(SCHEMA, 'enrollment', 'readwrite', (store) => {
      const attempts: IDBRequest<Attempts | undefined> = store.get(ATTEMPTS)
      attempts.onsuccess = () => {
        admission = admit(attempts.result, now)
        if (admission.admitted) store.put(admission.attempts, ATTEMPTS)
      }
      return attempts
    })
    return admission as unknown as Admission
  },
  resetAttempts: async () => {
    await transact(SCHEMA, 'enrollment', 'readwrite', (store) => store.delete(ATTEMPTS))
  },
}

export const indexedDbMemory: MemoryStore = {
  load: (vaultId) =>
    transact<Bytes | undefined>(SCHEMA, 'memory', 'readonly', (store) => store.get(vaultId)),
  update: (vaultId, change) =>
    // Encryption cannot wait inside a transaction, so a lock keeps windows apart.
    navigator.locks.request(`${SCHEMA.name}/memory`, async () => {
      const memory = await change(await indexedDbMemory.load(vaultId))
      await transact(SCHEMA, 'memory', 'readwrite', (store) => store.put(memory, vaultId))
    }) as Promise<void>,
  remove: async (vaultId) => {
    await transact(SCHEMA, 'memory', 'readwrite', (store) => store.delete(vaultId))
  },
}

export const indexedDbRecords: RecordCache = {
  load: async (vaultId) => {
    // An array sorts after every string, so this covers all records of the vault.
    const all = IDBKeyRange.bound([vaultId], [vaultId, []])
    const entries = await transact<{ id: string; record: Bytes }[]>(
      SCHEMA,
      'records',
      'readonly',
      (store) => store.getAll(all),
    )
    return new Map(entries.map(({ id, record }) => [id, record]))
  },
  update: async (vaultId, added, dropped) => {
    if (!added.size && !dropped.length) return
    await transact(
      SCHEMA,
      'records',
      'readwrite',
      (store) => {
        for (const id of dropped) store.delete([vaultId, id])
        for (const [id, record] of added) store.put({ id, record }, [vaultId, id])
        return undefined
      },
      'relaxed',
    )
  },
}
