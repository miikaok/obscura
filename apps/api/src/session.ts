import { randomToken, verifierOf } from './crypto'
import type { Env } from './env'
import { HttpError } from './http'

const IDLE_MS = 15 * 60_000
const ABSOLUTE_MS = 12 * 3_600_000
const TOUCH_MS = 60_000

/** Stage 1 proves the passkey, stage 2 proves the PIN as well. */
export type Stage = 1 | 2

export interface Session {
  tokenHash: string
  vaultId: string
  enrollmentId: string
  stage: Stage
}

interface SessionRow {
  vault_id: string
  enrollment_id: string
  stage: Stage
  seen_at: number
  expires_at: number
}

export async function openSession(
  env: Env,
  vaultId: string,
  enrollmentId: string,
  stage: Stage,
): Promise<string> {
  const token = randomToken()
  const now = Date.now()
  await env.DB.batch([
    // One live session per enrollment: opening a new one ends the previous one.
    env.DB.prepare('DELETE FROM sessions WHERE enrollment_id = ?').bind(enrollmentId),
    env.DB.prepare(
      `INSERT INTO sessions (token_hash, vault_id, enrollment_id, stage, seen_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(await verifierOf(token), vaultId, enrollmentId, stage, now, now + ABSOLUTE_MS),
  ])
  return token
}

/** Every request passes through here, including single chunk reads. */
export async function requireSession(request: Request, env: Env, stage: Stage): Promise<Session> {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get('authorization') ?? '')?.[1]
  if (!token) throw new HttpError(401, 'unauthorized')
  const tokenHash = await verifierOf(token)
  const row = await env.DB.prepare(
    'SELECT vault_id, enrollment_id, stage, seen_at, expires_at FROM sessions WHERE token_hash = ?',
  )
    .bind(tokenHash)
    .first<SessionRow>()
  const now = Date.now()
  if (!row || row.expires_at <= now || row.seen_at + IDLE_MS <= now) {
    throw new HttpError(401, 'unauthorized')
  }
  if (row.stage < stage) throw new HttpError(403, 'pin_required')
  if (row.seen_at + TOUCH_MS <= now) {
    await env.DB.prepare('UPDATE sessions SET seen_at = ? WHERE token_hash = ?')
      .bind(now, tokenHash)
      .run()
  }
  return { tokenHash, vaultId: row.vault_id, enrollmentId: row.enrollment_id, stage: row.stage }
}

export async function closeSession(env: Env, session: Session): Promise<void> {
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(session.tokenHash).run()
}
