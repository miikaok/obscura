// Which objects a vault consists of, and what they are called. Names are random
// identifiers and numbers; docs/format.md describes them.
import type { Bucket } from './bucket'
import { type Bytes, concat, fromBase64Url, toBase64Url } from './bytes'
import { ObscuraError } from './errors'

export type Base64Url = string
/** A chunk by its index, or one of the two other objects of a file. */
export type PartName = number | 'manifest' | 'thumbnail'

export const THUMBNAIL_MAX_BYTES = 256 * 1024

/**
 * What the owner says about an item. Objects never change: each statement has a
 * name of its own, so that two devices cannot overwrite each other.
 */
export const Revision = {
  /** Describes an unfinished import, so that another device can name it. */
  Draft: 0,
  /** Describes the item. Written once all of its parts are there. */
  Published: 1,
  /** Empty. Proves that the owner deleted the item, and is final. */
  Deleted: 2,
  /** Empty. Proves that the owner gave up the unfinished import. */
  Cancelled: 3,
} as const
export type Revision = (typeof Revision)[keyof typeof Revision]

const VAULT = 'vault'
const ID_BYTES = 16

/** How a vault introduces itself. Opens only with the recovery phrase. */
export interface VaultHeader {
  vaultId: Bytes
  recoveryId: Bytes
  wrappedVaultKey: Bytes
}

export async function readVaultHeader(bucket: Bucket): Promise<VaultHeader | undefined> {
  let object: Bytes
  try {
    object = await bucket.get(VAULT)
  } catch (error) {
    if (error instanceof ObscuraError && error.code === 'not_found') return undefined
    throw error
  }
  if (object.length <= 2 * ID_BYTES) throw new ObscuraError('integrity')
  return {
    vaultId: object.slice(0, ID_BYTES),
    recoveryId: object.slice(ID_BYTES, 2 * ID_BYTES),
    wrappedVaultKey: object.slice(2 * ID_BYTES),
  }
}

/** Never replaces a vault. Can be repeated when the answer got lost. */
export async function writeVaultHeader(bucket: Bucket, header: VaultHeader): Promise<void> {
  const object = concat(header.vaultId, header.recoveryId, header.wrappedVaultKey)
  const taken = async () => {
    const existing = await readVaultHeader(bucket)
    if (!existing) return false
    if (toBase64Url(existing.vaultId) !== toBase64Url(header.vaultId)) {
      throw new ObscuraError('vault_exists')
    }
    return true
  }
  if (await taken()) return
  try {
    await bucket.put(VAULT, object, { onlyNew: true })
  } catch (error) {
    if (!(error instanceof ObscuraError)) throw error
    if (error.code === 'conflict' && (await taken())) return
    // Some providers refuse the condition. The look above has to do then.
    if (error.code !== 'unexpected' && error.code !== 'storage_rejected') throw error
    await bucket.put(VAULT, object)
  }
}

/** Fails now, and not in the middle of an import, if the key lacks a right. */
export async function checkAccess(bucket: Bucket): Promise<void> {
  const key = `check/${toBase64Url(crypto.getRandomValues(new Uint8Array(ID_BYTES)))}`
  await bucket.put(key, new Uint8Array(ID_BYTES))
  if (!(await bucket.list(key)).has(key)) throw new ObscuraError('storage_rejected')
  // A key that cannot delete is a choice: deleted items then only stay hidden.
  await bucket.remove(key).catch(() => {})
}

/** Revisions that exist of each record, with their sizes. */
export type Revisions = Map<number, number>

export class VaultFolder {
  readonly #root: string

  constructor(
    private readonly bucket: Bucket,
    vaultId: Bytes,
  ) {
    this.#root = toBase64Url(vaultId)
  }

  #record = (id: string, revision: number) => `${this.#root}/records/${id}.${revision}`
  #part = (id: string, name: PartName | '') =>
    `${this.#root}/files/${id}/${typeof name === 'number' ? String(name).padStart(5, '0') : name}`

  putRecord = (id: string, revision: Revision, sealed: Base64Url, signal?: AbortSignal) =>
    this.bucket.put(this.#record(id, revision), fromBase64Url(sealed), { signal })
  getRecord = (id: string, revision: Revision, signal?: AbortSignal) =>
    this.bucket.get(this.#record(id, revision), signal)
  removeRecord = (id: string, revision: Revision) => this.bucket.remove(this.#record(id, revision))

  async revisions(id: string, signal?: AbortSignal): Promise<Revisions> {
    return (
      this.#sort(await this.bucket.list(this.#record(id, 0).slice(0, -1), signal)).get(id) ??
      new Map()
    )
  }

  async records(signal?: AbortSignal): Promise<Map<string, Revisions>> {
    return this.#sort(await this.bucket.list(`${this.#root}/records/`, signal))
  }

  #sort(objects: Map<string, number>): Map<string, Revisions> {
    const records = new Map<string, Revisions>()
    for (const [key, size] of objects) {
      const [, id, revision] = /\/records\/([\w-]{22})\.([0-3])$/.exec(key) ?? []
      if (!id) continue
      const revisions = records.get(id) ?? new Map<number, number>()
      records.set(id, revisions.set(Number(revision), size))
    }
    return records
  }

  putPart = (id: string, name: PartName, part: Bytes, hash: Bytes, signal?: AbortSignal) =>
    this.bucket.put(this.#part(id, name), part, { hash, signal })
  getPart = (id: string, name: PartName, signal?: AbortSignal) =>
    this.bucket.get(this.#part(id, name), signal)

  /** Sizes of the parts of one item, by name. */
  async parts(id: string, signal?: AbortSignal): Promise<Map<PartName, number>> {
    const parts = new Map<PartName, number>()
    for (const [key, size] of await this.bucket.list(this.#part(id, ''), signal)) {
      const name = /\/(\d{5}|manifest|thumbnail)$/.exec(key)?.[1]
      if (!name) continue
      parts.set(name === 'manifest' || name === 'thumbnail' ? name : Number(name), size)
    }
    return parts
  }

  /** Used space, and which items have parts. */
  async usage(signal?: AbortSignal): Promise<{ bytes: number; ids: Set<string> }> {
    const ids = new Set<string>()
    let bytes = 0
    for (const [key, size] of await this.bucket.list(`${this.#root}/`, signal)) {
      bytes += size
      const id = /\/files\/([\w-]{22})\//.exec(key)?.[1]
      if (id) ids.add(id)
    }
    return { bytes, ids }
  }

  async removeParts(id: string): Promise<void> {
    const names = [...(await this.parts(id)).keys()]
    await forEach(names, (name) => this.bucket.remove(this.#part(id, name)))
  }
}

const IN_FLIGHT = 8

/** Runs over all items, a few at a time. The first failure ends it. */
export async function forEach<T>(items: Iterable<T>, run: (item: T) => Promise<void>) {
  const queue = [...items]
  let failed = false
  const work = async () => {
    for (let item = queue.shift(); item !== undefined && !failed; item = queue.shift()) {
      await run(item).catch((error) => {
        failed = true
        throw error
      })
    }
  }
  await Promise.all(Array.from({ length: IN_FLIGHT }, work))
}
