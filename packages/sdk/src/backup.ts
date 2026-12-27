// Backups of a vault that is kept on the device: ordinary tar files that hold
// the same encrypted objects, under the same names, as a bucket would. Nothing
// is decrypted to write one, and only the recovery phrase opens it.
import { type Bytes, fromBase64Url, randomBytes, sha256, toBase64Url, utf8 } from './bytes'
import { ObscuraError } from './errors'
import {
  type Base64Url,
  encodeVaultHeader,
  objectNames,
  type PartName,
  parseName,
  parseVaultHeader,
  Revision,
  VAULT,
  type VaultHeader,
} from './layout'
import type { OutboxEntry, SealedPart } from './outbox'

/** An entry whose encryption is complete. */
export type SealedEntry = OutboxEntry & Required<Pick<OutboxEntry, 'sealed'>>
export const isSealed = (entry: OutboxEntry): entry is SealedEntry => entry.sealed !== undefined

/** Large enough to need few files, small enough for every file system. */
const VOLUME_BYTES = 2_000_000_000
const BLOCK = 512
/** Above the largest object of the format, a 16 MiB chunk with its overhead. */
const MAX_OBJECT_BYTES = 17 * 1024 * 1024

const padded = (size: number) => Math.ceil(size / BLOCK) * BLOCK

// ── Writing ──────────────────────────────────────────────────────────────────

export interface Volume {
  name: string
  /** Says inside the file which part of what it is. */
  label: string
  entries: SealedEntry[]
  /** Exact size of the file. */
  size: number
}

const entrySize = ({ sealed }: SealedEntry) =>
  [fromBase64Url(sealed.record).length, ...sealed.parts.map(({ size }) => size)].reduce(
    (sum, size) => sum + BLOCK + padded(size),
    0,
  )

/** Names an empty object at the start of each file. Files get renamed. */
const labelOf = (vaultId: Bytes, set: string, total: number, at: number, of: number) =>
  `${objectNames(vaultId).root}backup/${set}/${total}/${at}-of-${of}`
const LABEL = /^backup\/([\w-]{22})\/(\d{1,9})\/(\d{1,9})-of-(\d{1,9})$/

/**
 * Distributes items over files. No item is ever split between two. `total` counts
 * the items of the vault that this backup and earlier ones hold together.
 */
export function planVolumes(
  entries: SealedEntry[],
  total: number,
  { vaultId, ...header }: VaultHeader,
  now: Date,
  volumeBytes = VOLUME_BYTES,
): Volume[] {
  const empty = BLOCK + padded(encodeVaultHeader({ vaultId, ...header }).length) + 3 * BLOCK
  const volumes: Pick<Volume, 'entries' | 'size'>[] = []
  for (const entry of entries) {
    const size = entrySize(entry)
    const last = volumes.at(-1)
    if (last && last.size + size <= volumeBytes) {
      last.entries.push(entry)
      last.size += size
    } else {
      volumes.push({ entries: [entry], size: empty + size })
    }
  }
  const two = (value: number) => String(value).padStart(2, '0')
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(two).join('-')
  // With the time: two backups of one day must not replace each other.
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(two).join('')
  const kind = entries.length === total ? '' : '-new-items'
  const set = toBase64Url(randomBytes(16))
  const count = volumes.length
  return volumes.map((volume, at) => ({
    ...volume,
    name: `obscura-backup-${date}-${time}${kind}${count > 1 ? `-${at + 1}-of-${count}` : ''}.tar`,
    label: labelOf(vaultId, set, total, at + 1, count),
  }))
}

/** Reads an encrypted part, and refuses it unless it is what was once written. */
export async function readPart(
  read: (fileId: string, name: PartName) => Promise<Bytes | undefined>,
  fileId: string,
  { name, checksum }: SealedPart,
): Promise<Bytes> {
  // Browsers now and then lose a connection to their database. One damaged entry
  // fails again, and must not keep all others from being read.
  const bytes = await read(fileId, name)
    .catch(() => read(fileId, name))
    .catch(() => undefined)
  if (!bytes || toBase64Url(await sha256(bytes)) !== checksum) {
    throw new ObscuraError('local_copy_damaged')
  }
  return bytes
}

/** The bytes of one file, in pieces no larger than one encrypted part. */
export async function* writeVolume(
  volume: Volume,
  header: VaultHeader,
  read: (fileId: string, name: PartName) => Promise<Bytes | undefined>,
  signal?: AbortSignal,
): AsyncGenerator<Bytes, void> {
  const names = objectNames(header.vaultId)
  yield tarObject(VAULT, encodeVaultHeader(header))
  yield tarObject(volume.label, new Uint8Array())
  for (const { fileId, recordId, sealed } of volume.entries) {
    for (const part of sealed.parts) {
      signal?.throwIfAborted()
      yield tarObject(names.part(recordId, part.name), await readPart(read, fileId, part))
    }
    // After the parts, as in a bucket: a file that was cut off lists no half item.
    yield tarObject(names.record(recordId, Revision.Published), fromBase64Url(sealed.record))
  }
  yield new Uint8Array(2 * BLOCK)
}

function tarObject(name: string, body: Bytes): Bytes {
  const object = new Uint8Array(BLOCK + padded(body.length))
  const text = (at: number, value: string) => object.set(utf8(value), at)
  const octal = (value: number, length: number) =>
    `${value.toString(8).padStart(length - 1, '0')}\0`
  text(0, name)
  text(100, octal(0o600, 8))
  text(108, octal(0, 8))
  text(116, octal(0, 8))
  text(124, octal(body.length, 12))
  // No times: a backup says no more than the storage of a vault would.
  text(136, octal(0, 12))
  text(156, '0')
  text(257, 'ustar\x0000')
  text(148, `${octal(checksumOf(object), 7)} `)
  object.set(body, BLOCK)
  return object
}

/** Sum of the header's bytes, with its own field taken as spaces. */
function checksumOf(header: Uint8Array): number {
  let sum = 0
  for (let at = 0; at < BLOCK; at++) sum += at >= 148 && at < 156 ? 0x20 : (header[at] ?? 0)
  return sum
}

// ── Reading ──────────────────────────────────────────────────────────────────

export interface BackupItem {
  record?: Blob
  parts: Map<PartName, Blob>
}

/** What the chosen files say about themselves. Nothing vouches for it. */
export interface BackupGaps {
  /** A file ends too early, as after an interrupted copy. */
  cutOff: boolean
  /** A backup of several files was not chosen completely. */
  filesMissing: boolean
}

export interface Backup extends BackupGaps {
  header: VaultHeader
  /** Copies by record, one for each file. Nothing in here has been checked yet. */
  items: Map<Base64Url, BackupItem[]>
  /** How many items the vault had when the fullest of these backups was made. */
  total: number
}

/** Looks through the chosen files, which may come from anywhere. */
export async function readBackup(files: Blob[]): Promise<Backup> {
  let header: VaultHeader | undefined
  let cutOff = false
  const items = new Map<Base64Url, BackupItem[]>()
  const sets = new Map<string, { total: number; count: number; found: Set<number> }>()
  for (const file of files) {
    let own: VaultHeader | undefined
    const here = new Map<Base64Url, BackupItem>()
    for await (const { name, body } of tarObjects(file)) {
      if (!body) {
        cutOff = true
        continue
      }
      if (!own) {
        // Always the first object. Without it, this is some other file.
        if (name !== VAULT) throw new ObscuraError('backup_invalid')
        own = parseVaultHeader(await bytesOf(body))
        header ??= own
        if (toBase64Url(own.vaultId) !== toBase64Url(header.vaultId)) {
          throw new ObscuraError('backup_foreign')
        }
        continue
      }
      const object = parseName(name, own.vaultId)
      if (!object) {
        const label = name.slice(objectNames(own.vaultId).root.length)
        const [, set, total, at, of] = LABEL.exec(label) ?? []
        if (!set) continue
        const found = sets.get(set)?.found ?? new Set()
        sets.set(set, { total: Number(total), count: Number(of), found: found.add(Number(at)) })
        continue
      }
      const item: BackupItem = here.get(object.id) ?? { parts: new Map() }
      here.set(object.id, item)
      if (object.part !== undefined) item.parts.set(object.part, body)
      else if (object.revision === Revision.Published) item.record = body
    }
    if (!own) throw new ObscuraError('backup_invalid')
    // Of two copies one may be damaged, so none takes the place of another.
    for (const [id, item] of here) items.set(id, [...(items.get(id) ?? []), item])
  }
  if (!header) throw new ObscuraError('backup_invalid')
  const parts = [...sets.values()]
  return {
    header,
    items,
    cutOff,
    filesMissing: parts.some(({ found, count }) => found.size < count),
    total: parts.reduce((most, { total }) => Math.max(most, total), 0),
  }
}

export async function bytesOf(blob: Blob): Promise<Bytes> {
  try {
    return new Uint8Array(await blob.arrayBuffer())
  } catch {
    // Moved or deleted since it was chosen, or not downloaded from a cloud.
    throw new ObscuraError('source_unreadable')
  }
}

/** Every object in a tar file. One without a body is where the file was cut off. */
async function* tarObjects(file: Blob): AsyncGenerator<{ name: string; body?: Blob }> {
  let at = 0
  while (at + BLOCK <= file.size) {
    const block = await bytesOf(file.slice(at, at + BLOCK))
    if (block.every((byte) => byte === 0)) {
      // An interrupted copy may have its full length already, filled with zeros.
      if (file.size === at + 2 * BLOCK) return
      break
    }
    const field = (from: number, length: number) =>
      new TextDecoder().decode(block.subarray(from, from + length)).replace(/[\0 ].*$/s, '')
    const size = Number.parseInt(field(124, 12), 8)
    const valid = Number.parseInt(field(148, 8), 8) === checksumOf(block)
    if (!valid || !(size >= 0 && size <= MAX_OBJECT_BYTES)) {
      if (at === 0) throw new ObscuraError('backup_invalid')
      break
    }
    const start = at + BLOCK
    if (start + size > file.size) break
    yield { name: field(0, 100), body: file.slice(start, start + size) }
    at = start + padded(size)
  }
  // It does not end with exactly the two empty blocks that belong there.
  yield { name: '' }
}
