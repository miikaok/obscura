import type {
  ConfirmedPartsResponse,
  PendingUpload,
  RecordEntry,
  RecordsResponse,
} from '@obscura/sdk/protocol'
import {
  CHECKSUM_HEADER,
  MAX_CHUNKS,
  MAX_PIN_FAILURES,
  THUMBNAIL_MAX_BYTES,
} from '@obscura/sdk/protocol'
import { fromBase64Url, randomToken, today } from './crypto'
import type { Env } from './env'
import { badRequest, binary, empty, HttpError, type Input, isId, json, notFound } from './http'
import { ChecksumMismatch, objectStore } from './object-store'
import type { Session } from './session'

const OVERHEAD = 36
const MAX_PART_BYTES = 16 * 1024 * 1024 + OVERHEAD
const MAX_RECORD_BYTES = 4096
const RECORDS_PAGE = 500
const PARTS_PAGE = 2000

const manifestLimit = (chunkCount: number) => OVERHEAD + 75 + 37 * chunkCount

interface FileRow {
  chunk_count: number
  part_bytes: number
  reserved_bytes: number
  record_id: string
  folder: string
}

async function fileOf(env: Env, session: Session, id: string, state: 'pending' | 'published') {
  if (!isId(id)) throw notFound()
  const row = await env.DB.prepare(
    `SELECT chunk_count, part_bytes, reserved_bytes, record_id, folder FROM files
     WHERE id = ? AND vault_id = ? AND state = ?`,
  )
    .bind(id, session.vaultId, state)
    .first<FileRow>()
  if (!row) throw notFound()
  return row
}

/** Where a part is stored, what it has to be and how large it may get. */
function describePart(session: Session, part: string, file: FileRow) {
  const prefix = `${session.vaultId}/${file.folder}/`
  if (part === 'manifest') {
    return { key: prefix + part, kind: 2, limit: manifestLimit(file.chunk_count) }
  }
  if (part === 'thumbnail') return { key: prefix + part, kind: 3, limit: THUMBNAIL_MAX_BYTES }
  if (!/^(0|[1-9]\d{0,4})$/.test(part) || Number(part) >= file.chunk_count) throw notFound()
  return { key: prefix + part.padStart(5, '0'), kind: 1, limit: file.part_bytes }
}

export async function createUpload(env: Env, session: Session, input: Input) {
  const id = input.id('id')
  const chunkCount = input.integer('chunkCount', 1, MAX_CHUNKS)
  const partBytes = input.integer('partBytes', OVERHEAD + 1, MAX_PART_BYTES)
  const recordId = input.id('recordId')
  const reserved = chunkCount * partBytes + manifestLimit(chunkCount) + THUMBNAIL_MAX_BYTES
  // Published before, or deleted since. Its record tells the client which.
  const known = await env.DB.prepare('SELECT 1 FROM records WHERE vault_id = ? AND id = ?')
    .bind(session.vaultId, recordId)
    .first()
  if (known) throw new HttpError(409, 'conflict')
  const statements = [
    // Violates the CHECK, and so rolls back the batch, when the cap is reached.
    env.DB.prepare('UPDATE usage SET bytes = bytes + ?, cap = ? WHERE id = 1').bind(
      reserved,
      Number(env.STORAGE_CAP_BYTES),
    ),
    env.DB.prepare(
      `INSERT INTO files (id, vault_id, record_id, state, chunk_count, part_bytes, reserved_bytes,
                          pending_record, created_day, folder)
       VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      session.vaultId,
      recordId,
      chunkCount,
      partBytes,
      reserved,
      input.base64('record', MAX_RECORD_BYTES),
      today(),
      randomToken(16),
    ),
  ]
  try {
    await env.DB.batch(statements)
  } catch (error) {
    if (String(error).includes('CHECK')) throw new HttpError(507, 'storage_full')
    if (!String(error).includes('UNIQUE')) throw error
    // A retry of a request whose response was lost is fine; a reused id is not.
    const same = await env.DB.prepare(
      `SELECT 1 FROM files WHERE id = ? AND vault_id = ? AND record_id = ? AND chunk_count = ?
       AND part_bytes = ? AND state = 'pending'`,
    )
      .bind(id, session.vaultId, recordId, chunkCount, partBytes)
      .first()
    if (!same) throw new HttpError(409, 'conflict')
  }
  return empty()
}

export async function listUploads(env: Env, session: Session) {
  const { results } = await env.DB.prepare(
    `SELECT id, record_id AS recordId, chunk_count AS chunkCount, pending_record AS record
     FROM files WHERE vault_id = ? AND state = 'pending' ORDER BY rowid`,
  )
    .bind(session.vaultId)
    .all<PendingUpload>()
  return json({ uploads: results })
}

export async function confirmedParts(env: Env, session: Session, id: string, url: URL) {
  await fileOf(env, session, id, 'pending')
  const { results } = await env.DB.prepare(
    `SELECT name, checksum FROM parts WHERE file_id = ? AND stored = 1 AND name > ?
     ORDER BY name LIMIT ?`,
  )
    .bind(id, url.searchParams.get('after') ?? '', PARTS_PAGE)
    .all<{ name: string; checksum: string }>()
  return json({
    parts: results.map(({ name, checksum }) => [name, checksum]),
    next: results.length === PARTS_PAGE ? (results.at(-1)?.name ?? null) : null,
  } satisfies ConfirmedPartsResponse)
}

/**
 * Lets nothing into the bucket that does not start like a sealed object of the
 * right kind. This cannot prove encryption, but it stops a faulty client that
 * sends a photo as it is.
 */
async function takeHeader(body: ReadableStream, kind: number): Promise<Uint8Array> {
  const reader = body.getReader({ mode: 'byob' })
  const { value: head } = await reader.readAtLeast(8, new Uint8Array(8))
  if (!head || head.join() !== [0x4f, 0x42, 0x53, 1, kind, 1, 0, 0].join()) {
    await reader.cancel()
    throw badRequest()
  }
  reader.releaseLock()
  return head
}

/** Puts a body together again. It tells the store its length in advance. */
function withHeader(head: Uint8Array, body: ReadableStream, size: number): ReadableStream {
  const { readable, writable } = new FixedLengthStream(size)
  const forward = async () => {
    const writer = writable.getWriter()
    await writer.write(head)
    writer.releaseLock()
    await body.pipeTo(writable)
  }
  // If it breaks off, the store sees a short body and refuses it.
  forward().catch(() => {})
  return readable
}

/**
 * Stores one encrypted part. The store checks the checksum while it writes.
 * Stored parts are immutable: repeating the same bytes succeeds, anything else
 * is refused, because one key must never encrypt two versions.
 */
export async function putPart(
  request: Request,
  env: Env,
  session: Session,
  id: string,
  part: string,
) {
  const file = await fileOf(env, session, id, 'pending')
  const { key, kind, limit } = describePart(session, part, file)
  const size = Number(request.headers.get('content-length') ?? Number.NaN)
  if (!request.body || !(size > OVERHEAD)) throw badRequest()
  if (size > limit) throw new HttpError(413, 'too_large')
  const checksum = request.headers.get(CHECKSUM_HEADER) ?? ''
  if (!/^[A-Za-z0-9_-]{43}$/.test(checksum)) throw badRequest()
  const head = await takeHeader(request.body, kind)

  const claim = await env.DB.prepare(
    `INSERT INTO parts (file_id, name, checksum, size)
     SELECT id, ?3, ?4, ?5 FROM files
     WHERE id = ?1 AND vault_id = ?2 AND state = 'pending' AND folder = ?6
     ON CONFLICT DO UPDATE SET stored = stored RETURNING checksum, size, stored`,
  )
    .bind(id, session.vaultId, part, checksum, size, file.folder)
    .first<{ checksum: string; size: number; stored: number }>()
  if (!claim) throw notFound()
  if (claim.checksum !== checksum || claim.size !== size) throw new HttpError(409, 'conflict')
  if (claim.stored) return empty()

  const body = withHeader(head, request.body, size)
  try {
    await objectStore(env).put(key, body, fromBase64Url(checksum))
  } catch (error) {
    if (error instanceof ChecksumMismatch) throw new HttpError(422, 'checksum_mismatch')
    throw error
  }
  // Not if the file was given up and started again while this was on its way.
  await env.DB.prepare(
    `UPDATE parts SET stored = 1
     WHERE file_id = ?1 AND name = ?2 AND file_id = (SELECT id FROM files WHERE id = ?1 AND folder = ?3)`,
  )
    .bind(id, part, file.folder)
    .run()
  return empty()
}

/** Makes a file visible, but only once every part is confirmed in storage. */
export async function publish(env: Env, session: Session, id: string, input: Input) {
  const record = input.base64('record', MAX_RECORD_BYTES)
  if (!isId(id)) throw notFound()
  const published = await env.DB.prepare(
    `SELECT 1 FROM files WHERE id = ? AND vault_id = ? AND state = 'published'`,
  )
    .bind(id, session.vaultId)
    .first()
  // A retry of a publish whose response was lost.
  if (published) return empty()
  const file = await fileOf(env, session, id, 'pending')
  const parts = await env.DB.prepare(
    `SELECT coalesce(sum(size), 0) AS bytes, count(*) - sum(stored) AS missing,
            sum(name = 'manifest') AS manifests, sum(name GLOB '[0-9]*') AS chunks
     FROM parts WHERE file_id = ?`,
  )
    .bind(id)
    .first<{ bytes: number; missing: number; manifests: number; chunks: number }>()
  if (parts?.missing !== 0 || parts.manifests !== 1 || parts.chunks !== file.chunk_count) {
    throw new HttpError(409, 'incomplete')
  }
  const { bytes } = parts

  // The file may have been deleted or published since it was looked up, so
  // every statement applies only to a row that is still pending.
  const pending = "id = ?1 AND vault_id = ?2 AND state = 'pending'"
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE usage SET bytes = bytes + ?3 - (SELECT reserved_bytes FROM files WHERE ${pending})
       WHERE id = 1 AND EXISTS (SELECT 1 FROM files WHERE ${pending})`,
    ).bind(id, session.vaultId, bytes),
    env.DB.prepare(
      `UPDATE vaults SET revision = revision + 1
       WHERE id = ?2 AND EXISTS (SELECT 1 FROM files WHERE ${pending})`,
    ).bind(id, session.vaultId),
    env.DB.prepare(
      `INSERT INTO records (vault_id, id, revision, seq, body)
       SELECT vault_id, record_id, 1, (SELECT revision FROM vaults WHERE id = ?2), ?3
       FROM files WHERE ${pending}`,
    ).bind(id, session.vaultId, record),
    env.DB.prepare(
      `DELETE FROM parts WHERE file_id = (SELECT id FROM files WHERE ${pending})`,
    ).bind(id, session.vaultId),
    env.DB.prepare(
      `UPDATE files SET state = 'published', reserved_bytes = ?3, pending_record = NULL
       WHERE ${pending}`,
    ).bind(id, session.vaultId, bytes),
  ])
  // Another request was faster. If it published the file, all is well.
  if (results.at(-1)?.meta.changes === 0) await fileOf(env, session, id, 'published')
  return empty()
}

export async function getPart(env: Env, session: Session, id: string, part: string) {
  const file = await fileOf(env, session, id, 'published')
  const { key, limit } = describePart(session, part, file)
  const object = await objectStore(env).get(key)
  if (!object) throw notFound()
  if (!(object.size <= limit)) throw new Error('The stored object has an impossible size')
  return binary(object.body, object.size)
}

export async function listRecords(env: Env, session: Session, url: URL) {
  const after = Number(url.searchParams.get('after') ?? '0')
  if (!Number.isSafeInteger(after) || after < 0) throw badRequest()
  const { results } = await env.DB.prepare(
    `SELECT id, revision, seq, body FROM records WHERE vault_id = ? AND seq > ?
     ORDER BY seq LIMIT ?`,
  )
    .bind(session.vaultId, after, RECORDS_PAGE)
    .all<RecordEntry>()
  const last = results.at(-1)
  return json({
    records: results,
    next: last && results.length === RECORDS_PAGE ? last.seq : null,
  } satisfies RecordsResponse)
}

/** Long enough for any upload that was under way to have ended. */
const PURGE_AGAIN_MS = 24 * 3_600_000

/**
 * Forgets a file in one transaction: frees its space, replaces its record, and
 * with it the wrapped file key, by the owner's proof of deletion, and notes that
 * its objects have to go. Objects are found by that note alone. Returns where
 * they are, or nothing if there was no such file.
 */
async function forget(
  env: Env,
  vaultId: string,
  id: string,
  state: string,
  proof: string | null,
): Promise<string | undefined> {
  const file = `id = ?1 AND vault_id = ?2 AND state IN (${state})`
  const prepare = (sql: string) => env.DB.prepare(sql).bind(id, vaultId)
  const results = await env.DB.batch<{ folder: string }>([
    prepare(
      `UPDATE usage SET bytes = bytes - (SELECT reserved_bytes FROM files WHERE ${file})
       WHERE id = 1 AND EXISTS (SELECT 1 FROM files WHERE ${file})`,
    ),
    prepare(
      `UPDATE vaults SET revision = revision + 1
       WHERE id = ?2 AND EXISTS (SELECT 1 FROM files WHERE ${file})`,
    ),
    env.DB.prepare(
      `UPDATE records SET body = ?3, revision = revision + 1,
              seq = (SELECT revision FROM vaults WHERE id = ?2)
       WHERE vault_id = ?2 AND id = (SELECT record_id FROM files WHERE ${file})`,
    ).bind(id, vaultId, proof),
    env.DB.prepare(
      `INSERT OR REPLACE INTO purges (prefix, not_before)
       SELECT vault_id || '/' || folder || '/', ?3 FROM files WHERE ${file}`,
    ).bind(id, vaultId, Date.now() + PURGE_AGAIN_MS),
    prepare(`DELETE FROM files WHERE ${file} RETURNING folder`),
  ])
  const folder = results.at(-1)?.results[0]?.folder
  return folder && `${vaultId}/${folder}/`
}

/** Deletes a published file, its record and all of its objects. */
export const deleteFile = (env: Env, session: Session, id: string, input: Input) =>
  remove(env, session, id, "'published'", input.base64('record', MAX_RECORD_BYTES))

/** Gives up an import. Refuses a file that turns out to be published. */
export const cancelUpload = (env: Env, session: Session, id: string) =>
  remove(env, session, id, "'pending'", null)

async function remove(env: Env, session: Session, id: string, state: string, proof: string | null) {
  if (!isId(id)) throw notFound()
  const prefix = await forget(env, session.vaultId, id, state, proof)
  if (!prefix) throw notFound()
  // If this fails, the note stays, and the cleanup does it later.
  await deleteObjects(env, prefix).catch(() => {})
  return empty()
}

async function deleteObjects(env: Env, prefix: string): Promise<void> {
  const store = objectStore(env)
  for (;;) {
    const keys = await store.list(prefix)
    if (keys.length === 0) return
    await store.remove(keys)
  }
}

const ABANDONED_AFTER_DAYS = 30
// The free plan allows 50 calls to other servers per run. An abandoned import
// and a purge need at least three each.
const ABANDONED_PER_RUN = 5
const PURGES_PER_RUN = 10

/** Hourly: drops what has expired, and objects that nothing refers to. */
export async function cleanUp(env: Env): Promise<void> {
  const now = Date.now()
  const [, , , abandoned, purges] = await env.DB.batch<Record<string, string>>([
    env.DB.prepare('DELETE FROM ceremonies WHERE expires_at <= ?').bind(now),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
    env.DB.prepare(
      'UPDATE enrollments SET share = NULL WHERE failures >= ? AND share IS NOT NULL',
    ).bind(MAX_PIN_FAILURES),
    env.DB.prepare(
      `SELECT id, vault_id FROM files WHERE state = 'pending' AND created_day < ? LIMIT ?`,
    ).bind(today() - ABANDONED_AFTER_DAYS, ABANDONED_PER_RUN),
    env.DB.prepare('SELECT prefix FROM purges WHERE not_before <= ? LIMIT ?').bind(
      now,
      PURGES_PER_RUN,
    ),
  ])
  for (const { id, vault_id } of abandoned?.results ?? []) {
    const prefix = await forget(env, vault_id as string, id as string, "'pending'", null)
    // Published in the meantime? Then nothing was forgotten.
    if (prefix) await deleteObjects(env, prefix)
  }
  const done: string[] = []
  for (const { prefix } of purges?.results ?? []) {
    await deleteObjects(env, prefix as string)
    done.push(prefix as string)
  }
  if (done.length > 0) {
    const marks = done.map(() => '?').join(', ')
    await env.DB.prepare(`DELETE FROM purges WHERE prefix IN (${marks})`)
      .bind(...done)
      .run()
  }
}
