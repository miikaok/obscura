// Requests that overtake each other. The handlers run here, with real D1 and
// R2, so that a second request can be placed exactly between two steps.
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { unlock } from '../src/accounts'
import type { Env } from '../src/env'
import { Input } from '../src/http'
import type { Session } from '../src/session'
import { cleanUp, publish, putPart as storePart } from '../src/storage'
import {
  type Account,
  type Api,
  b64,
  createUpload,
  enroll,
  part,
  putPart,
  sha,
  signIn,
  startApi,
} from './harness'

let api: Api
beforeAll(async () => {
  api = await startApi()
})
afterAll(() => api.mf.dispose())

const env = (over: object = {}) =>
  ({ DB: api.db, VAULT: api.bucket, STORAGE_CAP_BYTES: '9000000000', ...over }) as unknown as Env
const sessionOf = ({ vaultId, enrollmentId }: Account) =>
  ({ vaultId, enrollmentId, stage: 2, tokenHash: '' }) as unknown as Session

type Method = (...args: unknown[]) => Promise<unknown>
/** The bucket, with something happening right before or after one kind of call. */
function interrupted(name: string, when: 'before' | 'after', run: () => Promise<unknown>) {
  let done = false
  const once = async () => {
    if (!done) {
      done = true
      await run()
    }
  }
  return new Proxy(api.bucket as unknown as Record<string, Method>, {
    get(target, key: string) {
      const method = (target[key] as Method).bind(target)
      if (key !== name) return method
      return async (...args: unknown[]) => {
        if (when === 'before') await once()
        const result = await method(...args)
        if (when === 'after') await once()
        return result
      }
    },
  })
}

const cancel = (account: Account, id: string) =>
  api.call('DELETE', `uploads/${id}`, { token: account.token })
const record = () => new Input({ record: b64(randomBytes(548)) })
const objects = async (account: Account) =>
  (await api.bucket.list({ prefix: `${account.vaultId}/` })).objects.length
const visible = async (account: Account) => {
  const { body } = await api.call('GET', 'records', { token: account.token })
  return body.records.filter((entry: { body: string | null }) => entry.body !== null).length
}
const totals = () =>
  api.db
    .prepare(
      'SELECT (SELECT bytes FROM usage) AS counted, (SELECT coalesce(sum(reserved_bytes), 0) FROM files) AS held',
    )
    .first<{ counted: number; held: number }>()

async function readyUpload(account: Account) {
  const { id } = await createUpload(api, account.token, 1)
  await putPart(api, account.token, id, 0, part(500))
  await putPart(api, account.token, id, 'manifest', part(100))
  return id
}

it('a deletion during publish wins, and the space is counted once', async () => {
  const account = await enroll(api)
  const id = await readyUpload(account)
  const VAULT = interrupted('list', 'after', async () => {
    expect((await cancel(account, id)).status).toBe(204)
  })
  await expect(publish(env({ VAULT }), sessionOf(account), id, record())).rejects.toThrow()
  expect(await visible(account)).toBe(0)
  const { counted, held } = (await totals()) ?? { counted: -1, held: -2 }
  expect(counted).toBe(held)
})

it('two publishes at once make one file', async () => {
  const account = await enroll(api)
  const id = await readyUpload(account)
  const again = () =>
    api.call('POST', `uploads/${id}/publish`, {
      token: account.token,
      body: { record: b64(randomBytes(548)) },
    })
  const VAULT = interrupted('list', 'after', again)
  const response = await publish(env({ VAULT }), sessionOf(account), id, record())
  expect(response.status).toBe(204)
  expect(await visible(account)).toBe(1)
  const { counted, held } = (await totals()) ?? { counted: -1, held: -2 }
  expect(counted).toBe(held)
})

it('an upload that lands after its deletion is found and removed', async () => {
  const account = await enroll(api)
  const { id } = await createUpload(api, account.token, 1)
  const bytes = part(500)
  const bucket = interrupted('put', 'before', () => cancel(account, id))
  // Node's request body is not a stream of the kind that R2 takes.
  const VAULT = new Proxy(bucket, {
    get: (target, key: string) =>
      key === 'put'
        ? (name: string, _body: unknown, options: unknown) => target.put?.(name, bytes, options)
        : target[key],
  })
  const request = new Request('https://vault.test/', {
    method: 'PUT',
    body: bytes,
    headers: { 'content-length': `${bytes.length}`, 'x-obs-sha256': sha(bytes) },
  })
  await storePart(request, env({ VAULT }), sessionOf(account), id, '0')
  expect(await objects(account)).toBe(1)

  await cleanUp(env())
  expect(await objects(account), 'not before the day is over').toBe(1)
  await api.db.prepare('UPDATE purges SET not_before = 0').run()
  await cleanUp(env())
  expect(await objects(account)).toBe(0)
  expect(await api.db.prepare('SELECT count(*) AS n FROM purges').first('n')).toBe(0)
})

it('the cleanup does not touch an import that is published while it runs', async () => {
  const account = await enroll(api)
  const id = await readyUpload(account)
  await api.db
    .prepare('UPDATE files SET created_day = created_day - 31 WHERE id = ?')
    .bind(id)
    .run()
  // Selected as abandoned, then published before the cleanup gets to it.
  const DB = new Proxy(api.db as unknown as Record<string, Method>, {
    get(target, key: string) {
      const method = (target[key] as Method).bind(target)
      let first = true
      if (key !== 'batch') return method
      return async (...args: unknown[]) => {
        const result = await method(...args)
        if (first) {
          first = false
          await publish(env(), sessionOf(account), id, record()).catch(() => {})
        }
        return result
      }
    },
  })
  await cleanUp(env({ DB }))
  expect(await visible(account)).toBe(1)
  const read = await api.call('GET', `files/${id}/parts/0`, { token: account.token })
  expect(read.status).toBe(200)
})

it('an interrupted attempt neither counts a correct PIN nor spares the share', async () => {
  const account = await enroll(api)
  const { token } = (await signIn(api, account)).body
  const request = () =>
    new Request('https://vault.test/', { headers: { authorization: `Bearer ${token}` } })
  const stateOf = () =>
    api.db
      .prepare('SELECT share, failures FROM enrollments WHERE id = ?')
      .bind(account.enrollmentId)
      .first<{ share: string | null; failures: number }>()
  const broken = new Proxy(api.db as unknown as Record<string, Method>, {
    get: (target, key: string) =>
      key === 'batch'
        ? async () => {
            throw new Error('connection lost')
          }
        : (target[key] as Method).bind(target),
  })
  await expect(
    unlock(request(), env({ DB: broken }), new Input({ pinProof: account.pinProof })),
  ).rejects.toThrow('connection lost')
  expect(await stateOf()).toEqual({ share: account.share, failures: 0 })

  await api.db
    .prepare('UPDATE enrollments SET failures = 9 WHERE id = ?')
    .bind(account.enrollmentId)
    .run()
  const wrong = new Input({ pinProof: b64(randomBytes(32)) })
  await expect(unlock(request(), env(), wrong)).rejects.toMatchObject({ status: 410 })
  expect((await stateOf())?.share).toBeNull()
})
