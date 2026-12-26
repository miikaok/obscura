// Imports that are encrypted but not yet in the vault's storage. Everything in
// here is ciphertext, random or a digest of ciphertext, so it may stay on the
// device while the vault is locked.
import type { Bytes } from './bytes'
import { type Schema, transact } from './database'
import { ObscuraError } from './errors'
import type { Base64Url, PartName } from './layout'

export interface SealedPart {
  name: PartName
  size: number
  /** SHA-256 of the encrypted part. */
  checksum: Base64Url
}

export interface OutboxEntry {
  vaultId: Base64Url
  fileId: Base64Url
  recordId: Base64Url
  addedMs: number
  chunkCount: number
  /** Size of the largest encrypted chunk. */
  partBytes: number
  /** Sealed record of the unfinished import, so that it can be named later. */
  draft: Base64Url
  /** Set when every part is stored here. From then on no key is needed. */
  sealed?: { record: Base64Url; parts: SealedPart[] }
  /** Set before the storage first hears of this import. */
  announced?: boolean
  /** The record it had before another device gave it up. To be deleted. */
  formerId?: Base64Url
}

export interface Outbox {
  entries(): Promise<OutboxEntry[]>
  add(entry: OutboxEntry): Promise<void>
  /** Fails with `not_found` if the entry was removed, maybe by another tab. */
  update(entry: OutboxEntry): Promise<void>
  /**
   * Removes the entry and all of its parts, or nothing. With a condition, that is
   * checked in the same step. Returns whether there was something to remove.
   */
  remove(fileId: string, condition?: (entry: OutboxEntry) => boolean): Promise<boolean>
  /** Runs an upload. A second window that wants the same one waits. */
  claim<T>(fileId: string, signal: AbortSignal, run: () => Promise<T>): Promise<T>
  write(fileId: string, name: PartName, part: Bytes): Promise<void>
  read(fileId: string, name: PartName): Promise<Bytes | undefined>
  /** A rough figure from the browser. */
  freeBytes(): Promise<number>
}

const ENTRIES = 'entries'
const PARTS = 'parts'
// A database of its own: WebKit returns the space of deleted parts only when
// the whole database goes, which happens when the outbox is empty.
const SCHEMA: Schema = { name: 'obscura-outbox', version: 1, stores: [ENTRIES, PARTS] }

/** Keeps the removal of the empty database apart from everything else, in every tab. */
const exclusive = <T>(mode: LockMode, run: () => Promise<T>): Promise<T> =>
  navigator.locks.request(SCHEMA.name, { mode }, run) as Promise<T>

/** Held by every page that has ended a worker, until that page is gone. */
const LEFTOVERS = `${SCHEMA.name}/leftovers`
let marked = false

/**
 * To be called before a worker is terminated. WebKit can keep the connection of
 * such a worker open until its page closes, and removing the database would then
 * wait for that connection, with every other access queued behind it.
 */
export function keepOutboxDatabase(): void {
  if (marked) return
  marked = true
  void navigator.locks.request(LEFTOVERS, { mode: 'shared' }, () => new Promise(() => {}))
}

const exists = async () => (await indexedDB.databases()).some(({ name }) => name === SCHEMA.name)

async function access<T>(
  mode: IDBTransactionMode,
  run: (entries: IDBObjectStore, parts: IDBObjectStore) => IDBRequest<T>,
  durability?: IDBTransactionDurability,
): Promise<T> {
  try {
    return await exclusive('shared', () =>
      transact(SCHEMA, [ENTRIES, PARTS], mode, run, durability),
    )
  } catch (error) {
    const full = error instanceof DOMException && error.name === 'QuotaExceededError'
    throw full ? new ObscuraError('device_full') : error
  }
}

const removeIfEmpty = () =>
  exclusive('exclusive', async () => {
    const count = await transact(SCHEMA, ENTRIES, 'readonly', (entries) => entries.count())
    if (count !== 0) return
    await navigator.locks.request(LEFTOVERS, { ifAvailable: true }, async (lock) => {
      // Tried again when the app is next opened.
      if (lock) await removeDatabase()
    })
  })

const removeDatabase = () =>
  new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(SCHEMA.name)
    request.onsuccess = request.onerror = request.onblocked = () => resolve()
  })

export const browserOutbox: Outbox = {
  entries: async () => {
    if (!(await exists())) return []
    const entries = await access<OutboxEntry[]>('readonly', (store) => store.getAll())
    if (!entries.length) await removeIfEmpty()
    return entries
  },
  add: async (entry) => {
    await access('readwrite', (entries) => entries.add(entry, entry.fileId))
  },
  update: async (entry) => {
    const found = await access('readwrite', (entries) => {
      const key = entries.getKey(entry.fileId)
      key.onsuccess = () => key.result !== undefined && entries.put(entry, entry.fileId)
      return key
    })
    if (found === undefined) throw new ObscuraError('not_found')
  },
  remove: async (fileId, condition = () => true) => {
    if (!(await exists())) return false
    let removed = false
    await access('readwrite', (entries, parts) => {
      const found: IDBRequest<OutboxEntry | undefined> = entries.get(fileId)
      found.onsuccess = () => {
        if (!found.result || !condition(found.result)) return
        removed = true
        // An array sorts after every number and string, so this covers all names.
        parts.delete(IDBKeyRange.bound([fileId], [fileId, []]))
        entries.delete(fileId)
      }
      return found
    })
    if (removed) await removeIfEmpty()
    return removed
  },
  claim: (fileId, signal, run) =>
    navigator.locks.request(`${SCHEMA.name}/upload/${fileId}`, { signal }, run) as Promise<
      Awaited<ReturnType<typeof run>>
    >,
  write: async (fileId, name, part) => {
    // Flushed to disk together with the entry that declares the parts complete.
    await access(
      'readwrite',
      (entries, parts) => {
        // A part of an import that was given up would stay behind for good.
        const entry = entries.getKey(fileId)
        entry.onsuccess = () => entry.result !== undefined && parts.put(part, [fileId, name])
        return entry
      },
      'relaxed',
    )
  },
  read: (fileId, name) =>
    access<Bytes | undefined>('readonly', (_, parts) => parts.get([fileId, name])),
  freeBytes: async () => {
    const { quota, usage } = (await navigator.storage?.estimate?.()) ?? {}
    return quota === undefined ? Number.POSITIVE_INFINITY : quota - (usage ?? 0)
  },
}
