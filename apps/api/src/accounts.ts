import type {
  CeremonyResponse,
  EnrollBeginResponse,
  SessionResponse,
  UnlockResponse,
  VaultResponse,
} from '@obscura/sdk/protocol'
import { MAX_PIN_FAILURES } from '@obscura/sdk/protocol'
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server'
import { attemptState, WAIT_SQL } from './attempts'
import { beginCeremony, expired, readCeremony, takeCeremony } from './ceremony'
import { fromBase64Url, safeEqual, toBase64Url, today, verifierOf } from './crypto'
import type { Env } from './env'
import { badRequest, HttpError, type Input, json } from './http'
import { openSession, requireSession } from './session'

/** Long enough to write down 24 words by hand. */
const ENROLL_TTL_MS = 30 * 60_000
const SESSION_TTL_MS = 5 * 60_000
/** Magic, version, kind, suite, nonce, 32-byte key and tag. */
const WRAPPED_KEY_BYTES = 68

function relyingParty(request: Request) {
  const url = new URL(request.url)
  return { expectedOrigin: url.origin, expectedRPID: url.hostname }
}

/** Slows down guessing of setup codes and probing of recovery identifiers. */
async function limitByAddress(request: Request, env: Env): Promise<void> {
  const key = request.headers.get('cf-connecting-ip') ?? 'local'
  const { success } = await env.ENROLL_LIMIT.limit({ key })
  if (!success) throw new HttpError(429, 'rate_limited')
}

export async function beginEnrollment(request: Request, env: Env, input: Input) {
  await limitByAddress(request, env)
  const kind = input.string('kind', 16)
  if (kind === 'create') {
    if (!(await safeEqual(input.string('setupCode', 128), env.SETUP_CODE))) {
      throw new HttpError(403, 'setup_code_rejected')
    }
    const { vaults } = (await env.DB.prepare('SELECT COUNT(*) AS vaults FROM vaults').first<{
      vaults: number
    }>()) ?? { vaults: 0 }
    if (vaults >= Number(env.MAX_VAULTS)) throw new HttpError(403, 'vault_exists')
    return json(
      (await beginCeremony(env, 'create', null, ENROLL_TTL_MS)) satisfies EnrollBeginResponse,
    )
  }
  if (kind !== 'recover') throw badRequest()

  const vault = await env.DB.prepare(
    'SELECT id, recovery_verifier, recovery_key FROM vaults WHERE recovery_id = ?',
  )
    .bind(input.id('recoveryId'))
    .first<{ id: string; recovery_verifier: string; recovery_key: string }>()
  const verifier = await verifierOf(input.base64('recoveryProof', 32, true))
  if (!vault || !(await safeEqual(verifier, vault.recovery_verifier))) {
    throw new HttpError(403, 'recovery_rejected')
  }
  const ceremony = await beginCeremony(env, 'recover', vault.id, ENROLL_TTL_MS)
  return json({
    ...ceremony,
    vault: { id: vault.id, recoveryKey: vault.recovery_key },
  } satisfies EnrollBeginResponse)
}

export async function finishEnrollment(request: Request, env: Env, input: Input) {
  const ceremonyHash = await verifierOf(input.base64('ceremonyId', 32, true))
  const ceremony = await readCeremony(env, ceremonyHash, ['create', 'recover'])
  const registration = input.object('registration')
  const credentialId = registration.base64('id', 1023)
  const verification = await verifyRegistrationResponse({
    response: {
      id: credentialId,
      rawId: credentialId,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: registration.base64('clientDataJSON', 4096),
        attestationObject: registration.base64('attestationObject', 16_384),
      },
    },
    expectedChallenge: ceremony.challenge,
    ...relyingParty(request),
    requireUserVerification: true,
    supportedAlgorithmIDs: [-7],
  }).catch(() => ({ verified: false as const, registrationInfo: undefined }))
  if (!verification.verified) {
    await env.DB.prepare('DELETE FROM ceremonies WHERE id = ?').bind(ceremonyHash).run()
    throw new HttpError(403, 'passkey_rejected')
  }
  const { credential, credentialDeviceType } = verification.registrationInfo
  const syncable = credentialDeviceType === 'multiDevice'

  const enrollment = input.object('enrollment')
  const enrollmentId = enrollment.id('id')
  // Everything happens in one transaction that ends by consuming the ceremony,
  // so a failure leaves nothing half done and a repeated request does nothing.
  const open = 'EXISTS (SELECT 1 FROM ceremonies WHERE id = ?)'
  const statements: D1PreparedStatement[] = []
  let vaultId: string
  if (ceremony.kind === 'create') {
    const vault = input.object('vault')
    vaultId = vault.id('id')
    statements.push(
      env.DB.prepare(
        // Beyond the limit nothing is inserted, and the enrollment below violates
        // its foreign key. An id that exists must fail here, as a duplicate:
        // otherwise the enrollment would join a vault that belongs to another.
        `INSERT INTO vaults (id, created_day, recovery_id, recovery_verifier, recovery_key)
         SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM ceremonies WHERE id = ?7)
           AND ((SELECT COUNT(*) FROM vaults) < ?6 OR EXISTS (SELECT 1 FROM vaults WHERE id = ?1))`,
      ).bind(
        vaultId,
        today(),
        vault.id('recoveryId'),
        vault.base64('recoveryVerifier', 32, true),
        vault.base64('recoveryKey', WRAPPED_KEY_BYTES, true),
        Number(env.MAX_VAULTS),
        ceremonyHash,
      ),
    )
  } else {
    if (!ceremony.subject) throw badRequest()
    vaultId = ceremony.subject
    if (input.boolean('revokeOthers')) {
      statements.push(
        env.DB.prepare(`DELETE FROM enrollments WHERE vault_id = ? AND ${open}`).bind(
          vaultId,
          ceremonyHash,
        ),
      )
    }
  }
  statements.push(
    env.DB.prepare(
      `INSERT INTO enrollments (id, vault_id, credential_id, credential_key, credential_counter,
                                credential_syncable, pin_verifier, share, created_day)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${open}`,
    ).bind(
      enrollmentId,
      vaultId,
      credential.id,
      toBase64Url(credential.publicKey),
      credential.counter,
      syncable ? 1 : 0,
      enrollment.base64('pinVerifier', 32, true),
      enrollment.base64('share', 32, true),
      today(),
      ceremonyHash,
    ),
    env.DB.prepare('DELETE FROM ceremonies WHERE id = ?').bind(ceremonyHash),
  )
  try {
    const results = await env.DB.batch(statements)
    if (results.at(-1)?.meta.changes === 0) throw expired()
  } catch (error) {
    if (error instanceof HttpError) throw error
    // The client gives up on a conflict. After anything else it tries again.
    if (/UNIQUE|FOREIGN KEY/.test(String(error))) throw new HttpError(409, 'conflict')
    throw error
  }
  return json({
    token: await openSession(env, vaultId, enrollmentId, 2),
    credentialSyncable: syncable,
    attempts: attemptState(0, 0),
  } satisfies SessionResponse)
}

export async function beginSession(env: Env, input: Input) {
  const enrollmentId = input.id('enrollmentId')
  const known = await env.DB.prepare('SELECT 1 FROM enrollments WHERE id = ?')
    .bind(enrollmentId)
    .first()
  if (!known) throw new HttpError(404, 'unknown_enrollment')
  const ceremony = await beginCeremony(env, 'session', enrollmentId, SESSION_TTL_MS)
  return json(ceremony satisfies CeremonyResponse)
}

interface EnrollmentRow {
  vault_id: string
  credential_id: string
  credential_key: string
  credential_counter: number
  credential_syncable: number
  failures: number
  retry_at: number
}

/** Account authentication: proves the passkey, and reveals nothing by itself. */
export async function finishSession(request: Request, env: Env, input: Input) {
  const ceremony = await takeCeremony(env, input.base64('ceremonyId', 32, true), ['session'])
  const enrollment = await env.DB.prepare(
    `SELECT vault_id, credential_id, credential_key, credential_counter, credential_syncable,
            failures, retry_at
     FROM enrollments WHERE id = ?`,
  )
    .bind(ceremony.subject)
    .first<EnrollmentRow>()
  if (!enrollment || !ceremony.subject) throw new HttpError(404, 'unknown_enrollment')

  const assertion = input.object('assertion')
  const credentialId = assertion.base64('id', 1023)
  if (credentialId !== enrollment.credential_id) throw new HttpError(403, 'passkey_rejected')
  const verification = await verifyAuthenticationResponse({
    response: {
      id: credentialId,
      rawId: credentialId,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: assertion.base64('clientDataJSON', 4096),
        authenticatorData: assertion.base64('authenticatorData', 4096),
        signature: assertion.base64('signature', 512),
      },
    },
    expectedChallenge: ceremony.challenge,
    ...relyingParty(request),
    credential: {
      id: enrollment.credential_id,
      publicKey: fromBase64Url(enrollment.credential_key),
      counter: enrollment.credential_counter,
    },
    requireUserVerification: true,
  }).catch(() => ({ verified: false as const, authenticationInfo: undefined }))
  if (!verification.verified) throw new HttpError(403, 'passkey_rejected')

  await env.DB.prepare('UPDATE enrollments SET credential_counter = ? WHERE id = ?')
    .bind(verification.authenticationInfo.newCounter, ceremony.subject)
    .run()
  return json({
    token: await openSession(env, enrollment.vault_id, ceremony.subject, 1),
    credentialSyncable: enrollment.credential_syncable === 1,
    attempts: attemptState(enrollment.failures, enrollment.retry_at),
  } satisfies SessionResponse)
}

/**
 * Vault unlock, server half: trades a correct PIN proof for this enrollment's
 * key share. Comparing, counting, waiting and destroying are one transaction, so
 * neither parallel requests nor an interruption can buy a guess. Both sides of
 * the comparison are hashes of 256-bit secrets, so its timing tells nothing.
 */
export async function unlock(request: Request, env: Env, input: Input) {
  const session = await requireSession(request, env, 1)
  const verifier = await verifierOf(input.base64('pinProof', 32, true))
  const now = Date.now()
  const [counted] = await env.DB.batch<EnrollmentState>([
    env.DB.prepare(
      `UPDATE enrollments SET
         failures = CASE WHEN pin_verifier = ?4 THEN 0 ELSE failures + 1 END,
         failures_before = CASE WHEN pin_verifier = ?4 THEN failures ELSE failures_before END,
         retry_at = CASE WHEN pin_verifier = ?4 THEN 0 ELSE ?3 + ${WAIT_SQL} END,
         share = CASE WHEN pin_verifier <> ?4 AND failures + 1 >= ?2 THEN NULL ELSE share END
       WHERE id = ?1 AND share IS NOT NULL AND failures < ?2 AND retry_at <= ?3
       RETURNING share, failures, failures_before, retry_at`,
    ).bind(session.enrollmentId, MAX_PIN_FAILURES, now, verifier),
    // Only a correct PIN that was allowed just now leaves this state behind.
    env.DB.prepare(
      `UPDATE sessions SET stage = 2, seen_at = ?1 WHERE token_hash = ?2 AND EXISTS (
         SELECT 1 FROM enrollments WHERE id = ?3 AND pin_verifier = ?4
           AND share IS NOT NULL AND failures = 0 AND retry_at = 0)`,
    ).bind(now, session.tokenHash, session.enrollmentId, verifier),
    env.DB.prepare(
      `DELETE FROM sessions WHERE enrollment_id = ?1
         AND EXISTS (SELECT 1 FROM enrollments WHERE id = ?1 AND share IS NULL)`,
    ).bind(session.enrollmentId),
  ])

  const row = counted?.results[0]
  if (row?.share && row.failures === 0) {
    return json({ share: row.share, failuresBefore: row.failures_before } satisfies UnlockResponse)
  }
  if (row?.share) {
    throw new HttpError(401, 'pin_incorrect', attemptState(row.failures, row.retry_at, now))
  }
  const state = await env.DB.prepare(
    'SELECT share, failures, failures_before, retry_at FROM enrollments WHERE id = ?',
  )
    .bind(session.enrollmentId)
    .first<EnrollmentState>()
  if (!state?.share) throw new HttpError(410, 'enrollment_destroyed')
  throw new HttpError(429, 'pin_wait', attemptState(state.failures, state.retry_at, now))
}

interface EnrollmentState {
  share: string | null
  failures: number
  failures_before: number
  retry_at: number
}

export async function vaultStatus(request: Request, env: Env) {
  const session = await requireSession(request, env, 2)
  const [used, enrollments] = await env.DB.batch<Record<string, number>>([
    env.DB.prepare(
      'SELECT COALESCE(SUM(reserved_bytes), 0) AS bytes FROM files WHERE vault_id = ?',
    ).bind(session.vaultId),
    env.DB.prepare(
      `SELECT COUNT(*) AS total, MAX(CASE WHEN id = ?2 THEN credential_syncable END) AS syncable
       FROM enrollments WHERE vault_id = ?1`,
    ).bind(session.vaultId, session.enrollmentId),
  ])
  return json({
    usedBytes: used?.results[0]?.bytes ?? 0,
    capBytes: Number(env.STORAGE_CAP_BYTES),
    enrollments: enrollments?.results[0]?.total ?? 0,
    credentialSyncable: enrollments?.results[0]?.syncable === 1,
  } satisfies VaultResponse)
}
