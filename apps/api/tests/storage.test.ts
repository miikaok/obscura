import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type Account,
  type Api,
  b64,
  createUpload,
  enroll,
  newId,
  part,
  putPart,
  sha,
  startApi,
} from './harness'

let api: Api
let owner: Account
let stranger: Account
beforeAll(async () => {
  api = await startApi()
  owner = await enroll(api)
  stranger = await enroll(api)
})
afterAll(() => api.mf.dispose())

const publish = (token: string, id: string) =>
  api.call('POST', `uploads/${id}/publish`, { token, body: { record: b64(randomBytes(548)) } })

async function storeFile(token: string) {
  const { id, recordId } = await createUpload(api, token)
  for (const index of [0, 1, 2]) await putPart(api, token, id, index, part(500 + index, index))
  await putPart(api, token, id, 'manifest', part(200))
  expect((await publish(token, id)).status).toBe(204)
  return { id, recordId }
}

describe('uploads', () => {
  it('publish only when every part is stored', async () => {
    const { id } = await createUpload(api, owner.token)
    await putPart(api, owner.token, id, 0, part(500))
    await putPart(api, owner.token, id, 2, part(502))
    expect((await publish(owner.token, id)).body.error).toBe('incomplete')
    await putPart(api, owner.token, id, 1, part(501))
    expect((await publish(owner.token, id)).body.error).toBe('incomplete')
    const unread = await api.call('GET', `files/${id}/parts/0`, { token: owner.token })
    expect(unread.status).toBe(404)
    await putPart(api, owner.token, id, 'manifest', part(200))
    expect((await publish(owner.token, id)).status).toBe(204)
    expect((await publish(owner.token, id)).status).toBe(204)
    const read = await api.call('GET', `files/${id}/parts/2`, { token: owner.token })
    expect(new Uint8Array(read.bytes)).toEqual(part(502))
    expect(read.headers.get('cache-control')).toBe('no-store')
  })

  it('verify the transfer checksum', async () => {
    const { id } = await createUpload(api, owner.token)
    const damaged = await putPart(api, owner.token, id, 0, part(500), sha(part(500, 9)))
    expect(damaged.body.error).toBe('checksum_mismatch')
    const chunks = await api.call('GET', `uploads/${id}/chunks`, { token: owner.token })
    expect(chunks.body.chunks).toEqual([])
  })

  it('accept identical retries and refuse to overwrite', async () => {
    const { id } = await createUpload(api, owner.token)
    expect((await putPart(api, owner.token, id, 0, part(500))).status).toBe(204)
    expect((await putPart(api, owner.token, id, 0, part(500))).status).toBe(204)
    expect((await putPart(api, owner.token, id, 0, part(500, 2))).body.error).toBe('conflict')
    const chunks = await api.call('GET', `uploads/${id}/chunks`, { token: owner.token })
    expect(chunks.body.chunks).toEqual([[0, sha(part(500))]])
  })

  it('refuse parts that were not declared', async () => {
    const { id } = await createUpload(api, owner.token)
    for (const name of [3, '03', '-1', '1e0', '..%2f..%2fx', 'record']) {
      expect((await putPart(api, owner.token, id, name, part(500))).status, `${name}`).toBe(404)
    }
    expect((await putPart(api, owner.token, id, 0, part(1001))).body.error).toBe('too_large')
    expect((await putPart(api, owner.token, id, 0, part(20))).body.error).toBe('bad_request')
  })

  it('cannot change a published file', async () => {
    const { id } = await storeFile(owner.token)
    expect((await putPart(api, owner.token, id, 0, part(500))).status).toBe(404)
    expect((await putPart(api, owner.token, id, 'thumbnail', part(100))).status).toBe(404)
  })
})

describe('ownership', () => {
  it('is enforced on every object operation', async () => {
    const { id } = await storeFile(owner.token)
    const pending = await createUpload(api, owner.token)
    const attempts: [string, string][] = [
      ['GET', `files/${id}/parts/0`],
      ['GET', `files/${id}/parts/manifest`],
      ['GET', `files/${id}/parts/thumbnail`],
      ['DELETE', `files/${id}`],
      ['DELETE', `uploads/${pending.id}`],
      ['GET', `uploads/${pending.id}/chunks`],
    ]
    for (const [method, route] of attempts) {
      expect((await api.call(method, route, { token: stranger.token })).status, route).toBe(404)
      expect((await api.call(method, route)).status, route).toBe(401)
      const forged = b64(randomBytes(32))
      expect((await api.call(method, route, { token: forged })).status, route).toBe(401)
    }
    expect((await putPart(api, stranger.token, pending.id, 0, part(500))).status).toBe(404)
    expect((await publish(stranger.token, pending.id)).status).toBe(404)
    const records = await api.call('GET', 'records', { token: stranger.token })
    expect(records.body.records).toEqual([])
    expect((await api.call('GET', `files/${id}/parts/0`, { token: owner.token })).status).toBe(200)
  })

  it('gives up an import without ever deleting a published file', async () => {
    const { id } = await storeFile(owner.token)
    const pending = await createUpload(api, owner.token)
    const remove = (route: string) => api.call('DELETE', route, { token: owner.token })
    expect((await remove(`uploads/${id}`)).status).toBe(404)
    expect((await remove(`files/${pending.id}`)).status).toBe(404)
    expect((await api.call('GET', `files/${id}/parts/0`, { token: owner.token })).status).toBe(200)
    expect((await remove(`uploads/${pending.id}`)).status).toBe(204)
  })

  it('refuses cross-site requests', async () => {
    for (const headers of [
      { origin: 'https://evil.example' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
    ]) {
      const response = await api.call('GET', 'records', { token: owner.token, headers })
      expect(response.status).toBe(403)
    }
  })
})

describe('deletion and quota', () => {
  it('removes objects, tombstones the record and frees the space', async () => {
    const account = await enroll(api)
    const usage = async () =>
      (await api.call('GET', 'vault', { token: account.token })).body.usedBytes as number
    const { id, recordId } = await storeFile(account.token)
    expect(await usage()).toBe(500 + 501 + 502 + 200)
    expect((await api.call('DELETE', `files/${id}`, { token: account.token })).status).toBe(204)
    expect(await usage()).toBe(0)
    expect((await api.bucket.list({ prefix: `${account.vaultId}/` })).objects).toEqual([])
    const { body } = await api.call('GET', 'records', { token: account.token })
    expect(body.records).toEqual([{ id: recordId, revision: 2, seq: 2, body: null }])
  })

  it('never reserves more than the cap, even in parallel', async () => {
    const small = await startApi({ capBytes: 2_000_000 })
    const { token } = await enroll(small)
    const results = await Promise.all(
      Array.from({ length: 6 }, () => createUpload(small, token, 1, 400_000)),
    )
    const accepted = results.filter(({ result }) => result.status === 204)
    const refused = results.filter(({ result }) => result.body?.error === 'storage_full')
    expect([accepted.length, refused.length]).toEqual([3, 3])
    await small.call('DELETE', `uploads/${accepted[0]?.id}`, { token })
    expect((await createUpload(small, token, 1, 400_000)).result.status).toBe(204)
    await small.mf.dispose()
  })

  it('treats a repeated create as the same upload, and a reused id as a conflict', async () => {
    const id = newId()
    const body = { id, recordId: newId(), chunkCount: 1, partBytes: 500, record: b64(part(548)) }
    const create = (token: string, change = {}) =>
      api.call('POST', 'uploads', { token, body: { ...body, ...change } })
    expect((await create(owner.token)).status).toBe(204)
    expect((await create(owner.token)).status).toBe(204)
    expect((await create(owner.token, { chunkCount: 2 })).body.error).toBe('conflict')
    expect((await create(stranger.token)).body.error).toBe('conflict')
  })
})

it('cleans up expired state and abandoned uploads, and nothing else', async () => {
  const kept = await storeFile(owner.token)
  const abandoned = await createUpload(api, owner.token)
  await putPart(api, owner.token, abandoned.id, 0, part(500))
  await api.db.prepare('UPDATE files SET created_day = created_day - 31').run()
  const recent = await createUpload(api, owner.token)
  const worker = await api.mf.getWorker()
  // A run takes a few at a time. The tests above left some more behind.
  for (let run = 0; run < 4; run++) await worker.scheduled({ cron: '17 * * * *' })
  const { results } = await api.db.prepare('SELECT id FROM files').all<{ id: string }>()
  const ids = results.map((row) => row.id)
  expect(ids).toContain(kept.id)
  expect(ids).toContain(recent.id)
  expect(ids).not.toContain(abandoned.id)
  const left = await api.bucket.list({ prefix: `${owner.vaultId}/${abandoned.id}/` })
  expect(left.objects).toEqual([])
})

it('rejects malformed input', async () => {
  const token = owner.token
  const cases: [string, unknown][] = [
    ['uploads', { id: 'short' }],
    ['uploads', { id: newId(), recordId: newId(), chunkCount: 0, partBytes: 99, record: 'AA' }],
    ['uploads', { id: newId(), recordId: newId(), chunkCount: 1.5, partBytes: 99, record: 'AA' }],
    ['uploads', []],
    ['uploads', null],
  ]
  for (const [route, body] of cases) {
    expect((await api.call('POST', route, { token, body })).status).toBe(400)
  }
  const huge = await api.call('POST', 'uploads', { token, body: { id: 'x'.repeat(70_000) } })
  expect(huge.status).toBe(413)
  expect((await api.call('GET', 'records?after=-1', { token })).status).toBe(400)
  expect((await api.call('GET', 'nope', { token })).status).toBe(404)
})
