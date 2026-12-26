import { randomToken, verifierOf } from './crypto'
import type { Env } from './env'
import { HttpError } from './http'

export type CeremonyKind = 'create' | 'recover' | 'session'

interface Ceremony {
  kind: CeremonyKind
  challenge: string
  /** Vault being recovered, or enrollment signing in. */
  subject: string | null
}

export async function beginCeremony(
  env: Env,
  kind: CeremonyKind,
  subject: string | null,
  ttlMs: number,
): Promise<{ ceremonyId: string; challenge: string }> {
  const ceremonyId = randomToken()
  const challenge = randomToken()
  await env.DB.prepare(
    'INSERT INTO ceremonies (id, kind, challenge, subject, expires_at) VALUES (?, ?, ?, ?, ?)',
  )
    // Whoever reads the database must not be able to finish a pending recovery.
    .bind(await verifierOf(ceremonyId), kind, challenge, subject, Date.now() + ttlMs)
    .run()
  return { ceremonyId, challenge }
}

type Row = Ceremony & { expires_at: number }

function usable(row: Row | null, kinds: CeremonyKind[]): Ceremony {
  if (!row || row.expires_at <= Date.now() || !kinds.includes(row.kind)) throw expired()
  return row
}

export const expired = () => new HttpError(400, 'ceremony_expired')

/** Consumes a ceremony. DELETE … RETURNING makes every challenge single-use. */
export async function takeCeremony(
  env: Env,
  ceremonyId: string,
  kinds: CeremonyKind[],
): Promise<Ceremony> {
  const row = await env.DB.prepare(
    'DELETE FROM ceremonies WHERE id = ? RETURNING kind, challenge, subject, expires_at',
  )
    .bind(await verifierOf(ceremonyId))
    .first<Row>()
  return usable(row, kinds)
}

/**
 * Reads a ceremony without consuming it. The caller has to do that in the same
 * transaction as its changes, and only change anything while the row exists.
 */
export async function readCeremony(
  env: Env,
  idHash: string,
  kinds: CeremonyKind[],
): Promise<Ceremony> {
  const row = await env.DB.prepare(
    'SELECT kind, challenge, subject, expires_at FROM ceremonies WHERE id = ?',
  )
    .bind(idHash)
    .first<Row>()
  return usable(row, kinds)
}
