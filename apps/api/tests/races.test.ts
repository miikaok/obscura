// Requests that overtake each other. The handlers run here, with real D1 and
// R2, so that a second request can be placed exactly between two steps.
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { unlock } from '../src/accounts'
import type { Env } from '../src/env'
import { Input } from '../src/http'
import { s3Store } from '../src/object-store'
import type { Session } from '../src/session'
import { cleanUp, publish } from '../src/storage'
import {
  type Account,
  type Api,
  b64,
  createUpload,
  enroll,
  manifest,
  newId,
  part,
  putPart,
  signIn,
  startApi,
} from './harness'

let api: Api
beforeAll(async () => {
  api = await startApi({ storage: 's3' })
})
afterAll(() => api.mf.dispose())

const env = (over: object = {}) =>
  ({ DB: api.db, STORAGE_CAP_BYTES: '9000000000', ...over }) as unknown as Env
const sessionOf = ({ vaultId, enrollmentId }: Account) =>
  ({ vaultId, enrollmentId, stage: 2, tokenHash: '' }) as unknown as Session

type Method = (...args: unknown[]) => Promise<unknown>
/** The database, with something happening right before its next transaction. */
function interrupted(run: () => Promise<unknown>) {
  let done = false
  return new Proxy(api.db as unknown as Record<string, Method>, {
    get(target, key: string) {
      const method = (target[key] as Method).bind(target)
      if (key !== 'batch') return method
      return async (...args: unknown[]) => {
        if (!done) {
          done = true
          await run()
        }
        return method(...args)
      }
    },
  })
}

const cancel = (account: Account, id: string) =>
  api.call('DELETE', `uploads/${id}`, { token: account.token })
const record = () => new Input({ record: b64(randomBytes(548)) })
const objects = async (account: Account) => (await api.objects.keys(`${account.vaultId}/`)).length
const runCleanUp = async () => (await api.mf.getWorker()).scheduled({ cron: '17 * * * *' })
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
  await putPart(api, account.token, id, 'manifest', manifest(100))
  return id
}

it('a deletion during publish wins, and the space is counted once', async () => {
  const account = await enroll(api)
  const id = await readyUpload(account)
  const DB = interrupted(async () => {
    expect((await cancel(account, id)).status).toBe(204)
  })
  await expect(publish(env({ DB }), sessionOf(account), id, record())).rejects.toMatchObject({
    code: 'not_found',
  })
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
  const DB = interrupted(again)
  const response = await publish(env({ DB }), sessionOf(account), id, record())
  expect(response.status).toBe(204)
  expect(await visible(account)).toBe(1)
  const { counted, held } = (await totals()) ?? { counted: -1, held: -2 }
  expect(counted).toBe(held)
})

it('an upload that lands after its deletion is found and removed', async () => {
  const account = await enroll(api)
  const { id } = await createUpload(api, account.token, 1)
  api.s3.before = async ({ method }) => {
    if (method !== 'PUT') return undefined
    api.s3.before = async () => undefined
    expect((await cancel(account, id)).status).toBe(204)
    return undefined
  }
  await putPart(api, account.token, id, 0, part(500))
  expect(await objects(account)).toBe(1)

  await runCleanUp()
  expect(await objects(account), 'not before the day is over').toBe(1)
  await api.db.prepare('UPDATE purges SET not_before = 0').run()
  await runCleanUp()
  expect(await objects(account)).toBe(0)
  expect(await api.db.prepare('SELECT count(*) AS n FROM purges').first('n')).toBe(0)
})

it('two different contents under one name never both reach the storage', async () => {
  const account = await enroll(api)
  const { id } = await createUpload(api, account.token, 1)
  const put = (seed: number) => putPart(api, account.token, id, 0, part(500, seed))
  let second: Awaited<ReturnType<typeof put>> | undefined
  api.s3.before = async ({ method }) => {
    if (method !== 'PUT') return undefined
    api.s3.before = async () => undefined
    second = await put(2)
    return undefined
  }
  expect((await put(1)).status).toBe(204)
  expect(second?.body.error).toBe('conflict')
  expect(await api.objects.read(`${await api.objects.folder(id)}00000`)).toEqual(
    Buffer.from(part(500, 1)),
  )
})

it('a part that was on its way when its file was started again does not count', async () => {
  const account = await enroll(api)
  const id = newId()
  const body = { id, recordId: newId(), chunkCount: 1, partBytes: 1000, record: b64(part(548)) }
  const create = () => api.call('POST', 'uploads', { token: account.token, body })
  const put = () => putPart(api, account.token, id, 0, part(500))
  await create()
  let again: Awaited<ReturnType<typeof put>> | undefined
  api.s3.before = async (first) => {
    if (first.method !== 'PUT') return undefined
    api.s3.before = async ({ method }) =>
      method === 'PUT' ? new Response(null, { status: 503 }) : undefined
    await cancel(account, id)
    await create()
    // Claims the name in the second attempt, without reaching the storage.
    again = await put()
    return undefined
  }
  await put()
  api.s3.before = async () => undefined
  expect(again?.status).toBe(500)
  const { parts } = (await api.call('GET', `uploads/${id}/parts`, { token: account.token })).body
  expect(parts).toEqual([])
  expect((await put()).status).toBe(204)
  expect(await api.objects.keys(await api.objects.folder(id))).toHaveLength(1)
})

it('objects that the storage refuses to delete are tried again later', async () => {
  const account = await enroll(api)
  const { id } = await createUpload(api, account.token, 1)
  await putPart(api, account.token, id, 0, part(500))
  api.s3.before = async ({ method }) =>
    method === 'POST'
      ? new Response('<DeleteResult><Error><Code>AccessDenied</Code></Error></DeleteResult>')
      : undefined
  const notes = () => api.db.prepare('SELECT count(*) AS n FROM purges').first('n')
  await api.db.prepare('DELETE FROM purges').run()
  expect((await cancel(account, id)).status).toBe(204)
  await api.db.prepare('UPDATE purges SET not_before = 0').run()
  await runCleanUp().catch(() => {})
  expect(await notes()).toBe(1)
  api.s3.before = async () => undefined
  await runCleanUp()
  expect([await notes(), await objects(account)]).toEqual([0, 0])
})

it('only takes the plain HTTPS address of a bucket', () => {
  const config = { region: '', accessKeyId: 'a', secretAccessKey: 'b' }
  for (const url of [
    'http://storage.test/b',
    'https://user:pass@storage.test/b',
    'https://storage.test/b?x=1',
    'storage.test/b',
  ]) {
    expect(() => s3Store({ ...config, url }), url).toThrow()
  }
  expect(() => s3Store({ ...config, url: 'https://storage.test/b/' })).not.toThrow()
})

it('a storage that fails is not believed', async () => {
  const account = await enroll(api)
  const { id } = await createUpload(api, account.token, 1)
  const put = () => putPart(api, account.token, id, 0, part(500))
  const stored = async () =>
    (await api.call('GET', `uploads/${id}/parts`, { token: account.token })).body.parts.length
  const answers: [Response, number][] = [
    [new Response('<Error><Code>SlowDown</Code></Error>', { status: 503 }), 500],
    [new Response('<Error><Code>BadDigest</Code></Error>', { status: 400 }), 422],
    [new Response(null, { status: 307, headers: { location: 'https://evil.test/' } }), 500],
  ]
  for (const [answer, status] of answers) {
    api.s3.before = async () => answer
    expect((await put()).status).toBe(status)
    expect(await stored()).toBe(0)
  }
  expect(api.s3.requests.filter(({ url }) => url.includes('evil'))).toEqual([])
  api.s3.before = async () => undefined
  expect((await put()).status).toBe(204)
  expect(await stored()).toBe(1)

  await putPart(api, account.token, id, 'manifest', manifest(100))
  await publish(env(), sessionOf(account), id, record())
  const read = () => api.call('GET', `files/${id}/parts/0`, { token: account.token })
  api.s3.before = async () => new Response(new Uint8Array(5000))
  expect((await read()).status, 'more than was ever stored').toBe(500)
  api.s3.before = async () =>
    new Response(null, { status: 302, headers: { location: 'https://evil.test/' } })
  expect((await read()).status, 'sent elsewhere').toBe(500)
  expect(api.s3.requests.filter(({ url }) => url.includes('evil'))).toEqual([])
  api.s3.before = async () => undefined
  expect((await read()).bytes).toEqual(Buffer.from(part(500)))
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
