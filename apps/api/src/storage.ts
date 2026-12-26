import type {
  ConfirmedChunksResponse,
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
import { fromBase64Url, today } from './crypto'
import type { Env } from './env'
import { badRequest, binary, empty, HttpError, type Input, isId, json, notFound } from './http'
import type { Session } from './session'

const OVERHEAD = 36
const MAX_PART_BYTES = 16 * 1024 * 1024 + OVERHEAD
const MAX_RECORD_BYTES = 4096
const RECORDS_PAGE = 500

const manifestLimit = (chunkCount: number) => OVERHEAD + 75 + 37 * chunkCount

interface FileRow {
  chunk_count: number
  part_bytes: number
  reserved_bytes: number
  record_id: string
}

async function fileOf(env: Env, session: Session, id: string, state: 'pending' | 'published') {
  if (!isId(id)) throw notFound()
  const row = await env.DB.prepare(
    `SELECT chunk_count, part_bytes, reserved_bytes, record_id FROM files
     WHERE id = ? AND vault_id = ? AND state = ?`,
  )
    .bind(id, session.vaultId, state)
    .first<FileRow>()
  if (!row) throw notFound()
  return row
}

/** Maps a part name to its object key, or rejects it. */
function partKey(session: Session, fileId: string, part: string, chunkCount: number): string {
  const prefix = `${session.vaultId}/${fileId}/`
  if (part === 'manifest' || part === 'thumbnail') return prefix + part
  if (!/^(0|[1-9]\d{0,4})$/.test(part) || Number(part) >= chunkCount) throw notFound()
  return prefix + part.padStart(5, '0')
}

export async function createUpload(env: Env, session: Session, input: Input) {
  const id = input.id('id')
  const chunkCount = input.integer('chunkCount', 1, MAX_CHUNKS)
  const partBytes = input.integer('partBytes', OVERHEAD + 1, MAX_PART_BYTES)
  const reserved = chunkCount * partBytes + manifestLimit(chunkCount) + THUMBNAIL_MAX_BYTES
  const statements = [
    // Violates the CHECK, and so rolls back the batch, when the cap is reached.
    env.DB.prepare('UPDATE usage SET bytes = bytes + ?, cap = ? WHERE id = 1').bind(
      reserved,
      Number(env.STORAGE_CAP_BYTES),
    ),
    env.DB.prepare(
      `INSERT INTO files (id, vault_id, record_id, state, chunk_count, part_bytes, reserved_bytes,
                          pending_record, created_day)
       VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      session.vaultId,
      input.id('recordId'),
      chunkCount,
      partBytes,
      reserved,
      input.base64('record', MAX_RECORD_BYTES),
      today(),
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
      .bind(id, session.vaultId, input.id('recordId'), chunkCount, partBytes)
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

export async function confirmedChunks(env: Env, session: Session, id: string, url: URL) {
  await fileOf(env, session, id, 'pending')
  const prefix = `${session.vaultId}/${id}/`
  const cursor = url.searchParams.get('cursor')
  const page = await env.VAULT.list({
    prefix,
    include: ['customMetadata'],
    ...(cursor ? { cursor } : {}),
  })
  const chunks: [number, string][] = []
  for (const object of page.objects) {
    const name = object.key.slice(prefix.length)
    const checksum = object.customMetadata?.sha256
    if (/^\d{5}$/.test(name) && checksum) chunks.push([Number(name), checksum])
  }
  return json({
    chunks,
    cursor: page.truncated ? page.cursor : null,
  } satisfies ConfirmedChunksResponse)
}

/**
 * Stores one encrypted part. R2 verifies the checksum while it writes. Stored
 * parts are immutable: repeating the same bytes succeeds, anything else is
 * refused, because it would mean the source file changed under the same key.
 */
export async function putPart(
  request: Request,
  env: Env,
  session: Session,
  id: string,
  part: string,
) {
  const file = await fileOf(env, session, id, 'pending')
  const key = partKey(session, id, part, file.chunk_count)
  const size = Number(request.headers.get('content-length') ?? Number.NaN)
  const limit =
    part === 'manifest'
      ? manifestLimit(file.chunk_count)
      : part === 'thumbnail'
        ? THUMBNAIL_MAX_BYTES
        : file.part_bytes
  if (!request.body || !(size > OVERHEAD)) throw badRequest()
  if (size > limit) throw new HttpError(413, 'too_large')
  const checksum = request.headers.get(CHECKSUM_HEADER) ?? ''
  if (!/^[A-Za-z0-9_-]{43}$/.test(checksum)) throw badRequest()

  let stored: R2Object | null
  try {
    stored = await env.VAULT.put(key, request.body, {
      sha256: fromBase64Url(checksum),
      customMetadata: { sha256: checksum },
      onlyIf: { etagDoesNotMatch: '*' },
    })
  } catch (error) {
    if (/checksum|sha-?256/i.test(String(error))) throw new HttpError(422, 'checksum_mismatch')
    throw error
  }
  if (!stored) {
    const existing = await env.VAULT.head(key)
    if (existing?.customMetadata?.sha256 !== checksum) throw new HttpError(409, 'conflict')
  }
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
  const prefix = `${session.vaultId}/${id}/`
  const chunks = new Set<string>()
  let manifest = false
  let bytes = 0
  let cursor: string | undefined
  do {
    const page: R2Objects = await env.VAULT.list({ prefix, ...(cursor ? { cursor } : {}) })
    for (const object of page.objects) {
      const name = object.key.slice(prefix.length)
      bytes += object.size
      if (/^\d{5}$/.test(name)) chunks.add(name)
      else if (name === 'manifest') manifest = true
    }
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  if (!manifest || chunks.size !== file.chunk_count) throw new HttpError(409, 'incomplete')

  // The file may have been deleted or published while its parts were counted, so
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
  const object = await env.VAULT.get(partKey(session, id, part, file.chunk_count))
  if (!object) throw notFound()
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
 * Forgets a file in one transaction: frees its space, empties its record and
 * notes that its objects have to go. Objects are found by that note alone.
 */
function forget(env: Env, vaultId: string, id: string, state: string) {
  const file = `id = ?1 AND vault_id = ?2 AND state IN (${state})`
  const prepare = (sql: string) => env.DB.prepare(sql).bind(id, vaultId)
  return env.DB.batch([
    prepare(
      `UPDATE usage SET bytes = bytes - (SELECT reserved_bytes FROM files WHERE ${file})
       WHERE id = 1 AND EXISTS (SELECT 1 FROM files WHERE ${file})`,
    ),
    prepare(
      `UPDATE vaults SET revision = revision + 1
       WHERE id = ?2 AND EXISTS (SELECT 1 FROM files WHERE ${file})`,
    ),
    prepare(
      `UPDATE records SET body = NULL, revision = revision + 1,
              seq = (SELECT revision FROM vaults WHERE id = ?2)
       WHERE vault_id = ?2 AND id = (SELECT record_id FROM files WHERE ${file})`,
    ),
    env.DB.prepare(
      `INSERT OR REPLACE INTO purges (prefix, not_before)
       SELECT vault_id || '/' || id || '/', ?3 FROM files WHERE ${file}`,
    ).bind(id, vaultId, Date.now() + PURGE_AGAIN_MS),
    prepare(`DELETE FROM files WHERE ${file}`),
  ])
}

/** Deletes a published file, its record and all of its objects. */
export const deleteFile = (env: Env, session: Session, id: string) =>
  remove(env, session, id, "'published'")

/** Gives up an import. Refuses a file that turns out to be published. */
export const cancelUpload = (env: Env, session: Session, id: string) =>
  remove(env, session, id, "'pending'")

async function remove(env: Env, session: Session, id: string, state: string) {
  if (!isId(id)) throw notFound()
  const results = await forget(env, session.vaultId, id, state)
  if (results.at(-1)?.meta.changes === 0) throw notFound()
  // If this fails, the note stays, and the cleanup does it later.
  await deleteObjects(env, `${session.vaultId}/${id}/`).catch(() => {})
  return empty()
}

async function deleteObjects(env: Env, prefix: string): Promise<void> {
  let truncated = true
  while (truncated) {
    const page = await env.VAULT.list({ prefix })
    if (page.objects.length > 0) await env.VAULT.delete(page.objects.map((object) => object.key))
    truncated = page.truncated
  }
}

const ABANDONED_AFTER_DAYS = 30
// The free plan allows 50 calls to D1 and R2 per run: three for an abandoned
// import and at least two for a purge.
const ABANDONED_PER_RUN = 5
const PURGES_PER_RUN = 15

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
    const results = await forget(env, vault_id as string, id as string, "'pending'")
    // Published in the meantime? Then nothing was forgotten.
    if (results.at(-1)?.meta.changes) await deleteObjects(env, `${vault_id}/${id}/`)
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
