// The one way this browser's IndexedDB is used: a connection per transaction,
// so that nothing keeps a database from being upgraded or removed.

export interface Schema {
  name: string
  version: number
  stores: string[]
}

export async function transact<T>(
  schema: Schema,
  stores: string | string[],
  mode: IDBTransactionMode,
  run: (...stores: IDBObjectStore[]) => IDBRequest<T> | undefined,
  durability: IDBTransactionDurability = 'strict',
): Promise<T> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(schema.name, schema.version)
    open.onupgradeneeded = () => {
      for (const store of schema.stores) {
        if (!open.result.objectStoreNames.contains(store)) open.result.createObjectStore(store)
      }
    }
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
    open.onblocked = () => reject(new DOMException('Database is blocked', 'InvalidStateError'))
  })
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(stores, mode, { durability })
      const names = Array.isArray(stores) ? stores : [stores]
      const request = run(...names.map((name) => transaction.objectStore(name)))
      transaction.oncomplete = () => resolve(request?.result as T)
      // Comes after every error, and only then the reason is known.
      transaction.onabort = () => reject(transaction.error)
    })
  } finally {
    database.close()
  }
}
