import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSoftAuthenticator } from '../../../tests/support/authenticator'
import {
  type Api,
  assertPasskey,
  b64,
  enroll,
  newId,
  register,
  SETUP_CODE,
  sha,
  signIn,
  startApi,
} from './harness'

let api: Api
beforeAll(async () => {
  api = await startApi()
})
afterAll(() => api.mf.dispose())

const unlock = (token: string, pinProof: string) =>
  api.call('POST', 'unlock', { token, body: { pinProof } })
const wrong = () => b64(randomBytes(32))

describe('enrollment', () => {
  it('needs the setup code', async () => {
    const response = await api.call('POST', 'enroll/begin', {
      body: { kind: 'create', setupCode: `${SETUP_CODE}x` },
    })
    expect(response.status).toBe(403)
    expect(response.body.error).toBe('setup_code_rejected')
  })

  it('rejects a passkey made for another origin or challenge, and burns the challenge', async () => {
    const body = { kind: 'create', setupCode: SETUP_CODE }
    const { passkey } = await enroll(api)
    const finish = (ceremonyId: string, registration: object) =>
      api.call('POST', 'enroll/finish', {
        body: {
          ceremonyId,
          registration,
          enrollment: { id: newId(), pinVerifier: wrong(), share: wrong() },
          vault: {
            id: newId(),
            recoveryId: newId(),
            recoveryVerifier: wrong(),
            recoveryKey: b64(randomBytes(68)),
          },
        },
      })
    const one = (await api.call('POST', 'enroll/begin', { body })).body
    const phished = await register(passkey, one.challenge, 'https://vault.example')
    expect((await finish(one.ceremonyId, phished)).body.error).toBe('passkey_rejected')
    const genuine = await register(passkey, one.challenge)
    expect((await finish(one.ceremonyId, genuine)).body.error).toBe('ceremony_expired')
    const two = (await api.call('POST', 'enroll/begin', { body })).body
    const stale = await register(passkey, one.challenge)
    expect((await finish(two.ceremonyId, stale)).body.error).toBe('passkey_rejected')
  })
})

describe('a pending enrollment', () => {
  /** Everything a finished setup sends, for a vault id of the caller's choice. */
  const setup = async (begin: { ceremonyId: string; challenge: string }, id: string) => ({
    ceremonyId: begin.ceremonyId,
    registration: await register(createSoftAuthenticator(), begin.challenge),
    enrollment: { id: newId(), pinVerifier: wrong(), share: wrong() },
    vault: {
      id,
      recoveryId: newId(),
      recoveryVerifier: wrong(),
      recoveryKey: b64(randomBytes(68)),
    },
  })
  const count = async (target: Api) =>
    (await target.db.prepare('SELECT count(*) AS n FROM enrollments').first<{ n: number }>())?.n

  it('cannot join a vault that belongs to someone else', async () => {
    const single = await startApi({ maxVaults: 1 })
    try {
      const body = { kind: 'create', setupCode: SETUP_CODE }
      const early = (await single.call('POST', 'enroll/begin', { body })).body
      const other = (await single.call('POST', 'enroll/begin', { body })).body
      const owner = await enroll(single)
      for (const [begin, id] of [
        [early, owner.vaultId],
        [other, newId()],
      ] as const) {
        const answer = await single.call('POST', 'enroll/finish', {
          body: await setup(begin, id),
        })
        expect(answer.body.error).toBe('conflict')
      }
      expect(await count(single)).toBe(1)
    } finally {
      await single.mf.dispose()
    }
  })

  it('counts once when it is sent twice at the same time', async () => {
    const body = { kind: 'create', setupCode: SETUP_CODE }
    const begin = (await api.call('POST', 'enroll/begin', { body })).body
    const before = (await count(api)) as number
    const answers = await Promise.all(
      [newId(), newId()].map(async (id) =>
        api.call('POST', 'enroll/finish', { body: await setup(begin, id) }),
      ),
    )
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 400])
    expect(await count(api)).toBe(before + 1)
  })

  it('cannot be finished by someone who reads the database', async () => {
    const body = { kind: 'create', setupCode: SETUP_CODE }
    const { ceremonyId } = (await api.call('POST', 'enroll/begin', { body })).body
    const { results } = await api.db.prepare('SELECT * FROM ceremonies').all()
    expect(JSON.stringify(results)).not.toContain(ceremonyId)
    expect(JSON.stringify(results)).toContain(sha(Buffer.from(ceremonyId, 'base64url')))
  })
})

describe('unlock', () => {
  it('releases the share only for passkey plus PIN', async () => {
    const account = await enroll(api)
    const session = await signIn(api, account)
    expect(session.status).toBe(200)
    expect(JSON.stringify(session.body)).not.toContain(account.share)

    for (const route of ['records', 'uploads', 'vault']) {
      const denied = await api.call('GET', route, { token: session.body.token })
      expect(denied.body.error, route).toBe('pin_required')
    }
    const unlocked = await unlock(session.body.token, account.pinProof)
    expect(unlocked.body.share).toBe(account.share)
    expect((await api.call('GET', 'records', { token: session.body.token })).status).toBe(200)
  })

  it('refuses a replayed or foreign assertion', async () => {
    const account = await enroll(api)
    const other = await enroll(api)
    const begin = async () =>
      (await api.call('POST', 'session/begin', { body: { enrollmentId: account.enrollmentId } }))
        .body
    const first = await begin()
    const body = {
      ceremonyId: first.ceremonyId,
      assertion: await assertPasskey(account, first.challenge),
    }
    expect((await api.call('POST', 'session/finish', { body })).status).toBe(200)
    const replay = await api.call('POST', 'session/finish', { body })
    expect(replay.body.error).toBe('ceremony_expired')
    const second = await begin()
    const foreign = await api.call('POST', 'session/finish', {
      body: {
        ceremonyId: second.ceremonyId,
        assertion: await assertPasskey(other, second.challenge),
      },
    })
    expect(foreign.body.error).toBe('passkey_rejected')
  })

  it('slows guessing down and finally destroys the share', async () => {
    const account = await enroll(api)
    const { token } = (await signIn(api, account)).body
    const skipWait = () =>
      api.db
        .prepare('UPDATE enrollments SET retry_at = 0 WHERE id = ?')
        .bind(account.enrollmentId)
        .run()
    const waits: number[] = []
    for (let attempt = 1; attempt <= 9; attempt++) {
      const response = await unlock(token, wrong())
      expect(response.body.error).toBe('pin_incorrect')
      expect(response.body.attempts.remaining).toBe(10 - attempt)
      waits.push(Math.round(response.body.attempts.waitMs / 60_000))
      if (attempt === 5) {
        const early = await unlock(token, account.pinProof)
        expect(early.body.error).toBe('pin_wait')
      }
      await skipWait()
    }
    expect(waits).toEqual([0, 0, 0, 0, 1, 5, 15, 60, 240])
    expect((await unlock(token, wrong())).body.error).toBe('enrollment_destroyed')
    const row = await api.db
      .prepare('SELECT share FROM enrollments WHERE id = ?')
      .bind(account.enrollmentId)
      .first<{ share: string | null }>()
    expect(row?.share).toBeNull()

    const again = (await signIn(api, account)).body.token
    expect((await unlock(again, account.pinProof)).body.error).toBe('enrollment_destroyed')
  })

  it('counts parallel guesses one by one', async () => {
    const account = await enroll(api)
    const { token } = (await signIn(api, account)).body
    const responses = await Promise.all(Array.from({ length: 20 }, () => unlock(token, wrong())))
    const evaluated = responses.filter((response) => response.body.error === 'pin_incorrect')
    expect(evaluated).toHaveLength(5)
    expect(responses.filter((response) => response.body.error === 'pin_wait')).toHaveLength(15)
  })

  it('resets the counter after a correct PIN', async () => {
    const account = await enroll(api)
    const { token } = (await signIn(api, account)).body
    await unlock(token, wrong())
    await unlock(token, wrong())
    const { status, body } = await unlock(token, account.pinProof)
    expect(status).toBe(200)
    expect(body.failuresBefore).toBe(2)
    expect((await signIn(api, account)).body.attempts.remaining).toBe(10)
    // Told once, not at every unlock from now on.
    const next = (await signIn(api, account)).body.token
    expect((await unlock(next, account.pinProof)).body.failuresBefore).toBe(0)
  })
})

describe('sessions', () => {
  it('end on lock, when idle and after their absolute lifetime', async () => {
    const account = await enroll(api)
    const alive = async (token: string) =>
      (await api.call('GET', 'vault', { token })).status === 200
    expect(await alive(account.token)).toBe(true)
    await api.call('DELETE', 'session', { token: account.token })
    expect(await alive(account.token)).toBe(false)

    for (const change of [
      'seen_at = seen_at - 900001',
      'seen_at = seen_at, expires_at = expires_at - 43200001',
    ]) {
      const { token } = (await signIn(api, account)).body
      await unlock(token, account.pinProof)
      expect(await alive(token)).toBe(true)
      await api.db
        .prepare(`UPDATE sessions SET ${change} WHERE enrollment_id = ?`)
        .bind(account.enrollmentId)
        .run()
      expect(await alive(token)).toBe(false)
    }
  })

  it('are stored only as hashes', async () => {
    const { token } = await enroll(api)
    const { results } = await api.db.prepare('SELECT * FROM sessions').all()
    expect(JSON.stringify(results)).not.toContain(token)
    expect(JSON.stringify(results)).toContain(sha(Buffer.from(token, 'base64url')))
  })
})

describe('recovery', () => {
  const recover = async (account: Awaited<ReturnType<typeof enroll>>, revokeOthers: boolean) => {
    const begin = await api.call('POST', 'enroll/begin', {
      body: {
        kind: 'recover',
        recoveryId: account.recoveryId,
        recoveryProof: account.recoveryProof,
      },
    })
    expect(begin.body.vault).toEqual({ id: account.vaultId, recoveryKey: account.recoveryKey })
    return api.call('POST', 'enroll/finish', {
      body: {
        ceremonyId: begin.body.ceremonyId,
        registration: await register(account.passkey, begin.body.challenge),
        enrollment: { id: newId(), pinVerifier: wrong(), share: wrong() },
        revokeOthers,
      },
    })
  }

  it('needs the full proof, not just the identifier', async () => {
    const account = await enroll(api)
    for (const recoveryId of [account.recoveryId, newId()]) {
      const response = await api.call('POST', 'enroll/begin', {
        body: { kind: 'recover', recoveryId, recoveryProof: wrong() },
      })
      expect(response.body.error).toBe('recovery_rejected')
    }
  })

  it('enrolls a new device and can remove a lost one', async () => {
    const account = await enroll(api)
    const added = await recover(account, false)
    expect((await api.call('GET', 'vault', { token: added.body.token })).body.enrollments).toBe(2)
    expect((await api.call('GET', 'vault', { token: account.token })).status).toBe(200)

    const replaced = await recover(account, true)
    expect((await api.call('GET', 'vault', { token: replaced.body.token })).body.enrollments).toBe(
      1,
    )
    expect((await api.call('GET', 'vault', { token: account.token })).status).toBe(401)
    const begin = await api.call('POST', 'session/begin', {
      body: { enrollmentId: account.enrollmentId },
    })
    expect(begin.body.error).toBe('unknown_enrollment')
  })
})

it('rate limits enrollment and recovery attempts', async () => {
  const limited = await startApi({ enrollLimit: 3 })
  const attempt = () =>
    limited.call('POST', 'enroll/begin', { body: { kind: 'create', setupCode: 'guess' } })
  const codes = []
  for (let i = 0; i < 5; i++) codes.push((await attempt()).status)
  expect(codes).toEqual([403, 403, 403, 429, 429])
  await limited.mf.dispose()
})

it('the setup code stops working once the vault exists', async () => {
  const single = await startApi({ maxVaults: 1 })
  try {
    await enroll(single)
    const again = await single.call('POST', 'enroll/begin', {
      body: { kind: 'create', setupCode: SETUP_CODE },
    })
    expect(again.status).toBe(403)
    expect(again.body.error).toBe('vault_exists')
  } finally {
    await single.mf.dispose()
  }
})

it('only one of two setups that started together gets the vault', async () => {
  const single = await startApi({ maxVaults: 1 })
  try {
    const results = await Promise.allSettled([enroll(single), enroll(single)])
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
    expect(await single.db.prepare('SELECT count(*) AS n FROM vaults').first('n')).toBe(1)
  } finally {
    await single.mf.dispose()
  }
})
