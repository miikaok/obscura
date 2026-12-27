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

export const VAULT = 'vault'
const ID_BYTES = 16

/** How a vault introduces itself. Opens only with the recovery phrase. */
export interface VaultHeader {
  vaultId: Bytes
  recoveryId: Bytes
  wrappedVaultKey: Bytes
}

export const encodeVaultHeader = ({ vaultId, recoveryId, wrappedVaultKey }: VaultHeader): Bytes =>
  concat(vaultId, recoveryId, wrappedVaultKey)

export function parseVaultHeader(object: Bytes): VaultHeader {
  if (object.length <= 2 * ID_BYTES) throw new ObscuraError('integrity')
  return {
    vaultId: object.slice(0, ID_BYTES),
    recoveryId: object.slice(ID_BYTES, 2 * ID_BYTES),
    wrappedVaultKey: object.slice(2 * ID_BYTES),
  }
}

/** Names of the objects that a vault's items consist of. */
export function objectNames(vaultId: Bytes) {
  const root = toBase64Url(vaultId)
  const part = (name: PartName) => (typeof name === 'number' ? String(name).padStart(5, '0') : name)
  return {
    root: `${root}/`,
    records: `${root}/records/`,
    /** Without a revision: what the names of all of them start with. */
    record: (id: Base64Url, revision?: Revision) => `${root}/records/${id}.${revision ?? ''}`,
    /** Without a name: what the names of all parts start with. */
    part: (id: Base64Url, name?: PartName) =>
      `${root}/files/${id}/${name === undefined ? '' : part(name)}`,
  }
}

interface ObjectName {
  id: Base64Url
  revision?: Revision
  part?: PartName
}

const RECORD = /^records\/([\w-]{22})\.([0-3])$/
const PART = /^files\/([\w-]{22})\/(\d{5}|manifest|thumbnail)$/

/** What an object is, or undefined if it is none of this vault's. */
export function parseName(name: string, vaultId: Bytes): ObjectName | undefined {
  const { root } = objectNames(vaultId)
  if (!name.startsWith(root)) return undefined
  const rest = name.slice(root.length)
  const [, recordId, revision] = RECORD.exec(rest) ?? []
  if (recordId) return { id: recordId, revision: Number(revision) as Revision }
  const [, id, part] = PART.exec(rest) ?? []
  if (!id || !part) return undefined
  return { id, part: part === 'manifest' || part === 'thumbnail' ? part : Number(part) }
}

export async function readVaultHeader(bucket: Bucket): Promise<VaultHeader | undefined> {
  let object: Bytes
  try {
    object = await bucket.get(VAULT)
  } catch (error) {
    if (error instanceof ObscuraError && error.code === 'not_found') return undefined
    throw error
  }
  return parseVaultHeader(object)
}

/** Never replaces a vault. Can be repeated when the answer got lost. */
export async function writeVaultHeader(bucket: Bucket, header: VaultHeader): Promise<void> {
  const object = encodeVaultHeader(header)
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
  readonly #names: ReturnType<typeof objectNames>

  constructor(
    private readonly bucket: Bucket,
    private readonly vaultId: Bytes,
  ) {
    this.#names = objectNames(vaultId)
  }

  putRecord = (id: string, revision: Revision, sealed: Base64Url, signal?: AbortSignal) =>
    this.bucket.put(this.#names.record(id, revision), fromBase64Url(sealed), { signal })
  getRecord = (id: string, revision: Revision, signal?: AbortSignal) =>
    this.bucket.get(this.#names.record(id, revision), signal)
  removeRecord = (id: string, revision: Revision) =>
    this.bucket.remove(this.#names.record(id, revision))

  async revisions(id: string, signal?: AbortSignal): Promise<Revisions> {
    return (await this.#records(this.#names.record(id), signal)).get(id) ?? new Map()
  }

  records = (signal?: AbortSignal): Promise<Map<string, Revisions>> =>
    this.#records(this.#names.records, signal)

  async #records(prefix: string, signal?: AbortSignal): Promise<Map<string, Revisions>> {
    const records = new Map<string, Revisions>()
    for (const [name, size] of await this.bucket.list(prefix, signal)) {
      const { id, revision } = parseName(name, this.vaultId) ?? {}
      if (!id || revision === undefined) continue
      const revisions = records.get(id) ?? new Map<number, number>()
      records.set(id, revisions.set(revision, size))
    }
    return records
  }

  putPart = (id: string, name: PartName, part: Bytes, hash: Bytes, signal?: AbortSignal) =>
    this.bucket.put(this.#names.part(id, name), part, { hash, signal })
  getPart = (id: string, name: PartName, signal?: AbortSignal) =>
    this.bucket.get(this.#names.part(id, name), signal)

  /** Sizes of the parts of one item, by name. */
  async parts(id: string, signal?: AbortSignal): Promise<Map<PartName, number>> {
    const parts = new Map<PartName, number>()
    for (const [name, size] of await this.bucket.list(this.#names.part(id), signal)) {
      const { part } = parseName(name, this.vaultId) ?? {}
      if (part !== undefined) parts.set(part, size)
    }
    return parts
  }

  /** Used space, and which items have parts. */
  async usage(signal?: AbortSignal): Promise<{ bytes: number; ids: Set<string> }> {
    const ids = new Set<string>()
    let bytes = 0
    for (const [name, size] of await this.bucket.list(this.#names.root, signal)) {
      bytes += size
      const { id, part } = parseName(name, this.vaultId) ?? {}
      if (id && part !== undefined) ids.add(id)
    }
    return { bytes, ids }
  }

  async removeParts(id: string): Promise<void> {
    const names = [...(await this.parts(id)).keys()]
    await forEach(names, (name) => this.bucket.remove(this.#names.part(id, name)))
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
