// What has to hold for any storage. Run for R2 and for an S3 provider.
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { S3 } from '../../../tests/support/s3'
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
  sha,
  startApi,
  thumbnail,
} from './harness'

export function testStorage(storage: 'r2' | 's3'): void {
  let api: Api
  let owner: Account
  let stranger: Account
  beforeAll(async () => {
    api = await startApi({ storage })
    owner = await enroll(api)
    stranger = await enroll(api)
  })
  afterAll(() => api.mf.dispose())

  const publish = (token: string, id: string) =>
    api.call('POST', `uploads/${id}/publish`, { token, body: { record: b64(randomBytes(548)) } })

  const tombstone = b64(randomBytes(36))
  const deleteFile = (token: string, id: string) =>
    api.call('POST', `files/${id}/delete`, { token, body: { record: tombstone } })

  async function storeFile(token: string) {
    const { id, recordId } = await createUpload(api, token)
    for (const index of [0, 1, 2]) await putPart(api, token, id, index, part(500 + index, index))
    await putPart(api, token, id, 'manifest', manifest())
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
      await putPart(api, owner.token, id, 'manifest', manifest())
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
      const stored = await api.call('GET', `uploads/${id}/parts`, { token: owner.token })
      expect(stored.body.parts).toEqual([])
    })

    it('accept identical retries and refuse to overwrite', async () => {
      const { id } = await createUpload(api, owner.token)
      expect((await putPart(api, owner.token, id, 0, part(500))).status).toBe(204)
      expect((await putPart(api, owner.token, id, 0, part(500))).status).toBe(204)
      expect((await putPart(api, owner.token, id, 0, part(500, 2))).body.error).toBe('conflict')
      const stored = await api.call('GET', `uploads/${id}/parts`, { token: owner.token })
      expect(stored.body.parts).toEqual([['0', sha(part(500))]])
    })

    it('refuse parts that were not declared', async () => {
      const { id } = await createUpload(api, owner.token)
      for (const name of [3, '03', '-1', '1e0', '..%2f..%2fx', 'record']) {
        expect((await putPart(api, owner.token, id, name, part(500))).status, `${name}`).toBe(404)
      }
      expect((await putPart(api, owner.token, id, 0, part(1001))).body.error).toBe('too_large')
      expect((await putPart(api, owner.token, id, 0, part(20))).body.error).toBe('bad_request')
    })

    it('take nothing that is not sealed', async () => {
      const { id } = await createUpload(api, owner.token)
      const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, ...randomBytes(400)])
      const attempts: [string | number, Uint8Array][] = [
        [0, jpeg],
        ['thumbnail', jpeg],
        // Sealed, but of another kind: a record, a wrapped key, a manifest.
        [0, part(500, 1, 4)],
        [0, part(500, 1, 5)],
        ['thumbnail', manifest()],
        ['manifest', part(200)],
      ]
      for (const [name, bytes] of attempts) {
        expect((await putPart(api, owner.token, id, name, bytes)).body.error).toBe('bad_request')
      }
      expect(await api.objects.keys(await api.objects.folder(id))).toEqual([])
    })

    it('refuse to start again under the record of a stored or deleted file', async () => {
      const { id, recordId } = await storeFile(owner.token)
      const body = { id, recordId, chunkCount: 3, partBytes: 1000, record: b64(part(548)) }
      const again = () => api.call('POST', 'uploads', { token: owner.token, body })
      expect((await again()).body.error).toBe('conflict')
      expect((await deleteFile(owner.token, id)).status).toBe(204)
      expect((await again()).body.error).toBe('conflict')
    })

    it('list everything stored, page by page', async () => {
      const { id } = await createUpload(api, owner.token, 5000)
      const insert = api.db.prepare(
        `INSERT INTO parts (file_id, name, checksum, size, stored)
       WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 4999)
       SELECT ?, i, 'x', 1, 1 FROM n`,
      )
      await insert.bind(id).run()
      const names = new Set<string>()
      let after = ''
      for (let page = 0; page < 5 && after !== null; page++) {
        const route = `uploads/${id}/parts?after=${after}`
        const { body } = await api.call('GET', route, { token: owner.token })
        for (const [name] of body.parts) names.add(name)
        after = body.next
      }
      expect(names.size).toBe(5000)
    })

    it('cannot change a published file', async () => {
      const { id } = await storeFile(owner.token)
      expect((await putPart(api, owner.token, id, 0, part(500))).status).toBe(404)
      expect((await putPart(api, owner.token, id, 'thumbnail', thumbnail())).status).toBe(404)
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
        ['POST', `files/${id}/delete`],
        ['DELETE', `uploads/${pending.id}`],
        ['GET', `uploads/${pending.id}/parts`],
      ]
      const body = { record: tombstone }
      for (const [method, route] of attempts) {
        expect(
          (
            await api.call(method, route, {
              token: stranger.token,
              ...(method === 'POST' ? { body } : {}),
            })
          ).status,
          route,
        ).toBe(404)
        expect((await api.call(method, route)).status, route).toBe(401)
        const forged = b64(randomBytes(32))
        expect((await api.call(method, route, { token: forged })).status, route).toBe(401)
      }
      expect((await putPart(api, stranger.token, pending.id, 0, part(500))).status).toBe(404)
      expect((await publish(stranger.token, pending.id)).status).toBe(404)
      const records = await api.call('GET', 'records', { token: stranger.token })
      expect(records.body.records).toEqual([])
      expect((await api.call('GET', `files/${id}/parts/0`, { token: owner.token })).status).toBe(
        200,
      )
    })

    it('gives up an import without ever deleting a published file', async () => {
      const { id } = await storeFile(owner.token)
      const pending = await createUpload(api, owner.token)
      const giveUp = (upload: string) =>
        api.call('DELETE', `uploads/${upload}`, { token: owner.token })
      expect((await giveUp(id)).status).toBe(404)
      expect((await deleteFile(owner.token, pending.id)).status).toBe(404)
      expect((await api.call('GET', `files/${id}/parts/0`, { token: owner.token })).status).toBe(
        200,
      )
      expect((await giveUp(pending.id)).status).toBe(204)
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
      const unproven = await api.call('POST', `files/${id}/delete`, {
        token: account.token,
        body: {},
      })
      expect(unproven.status).toBe(400)
      expect((await deleteFile(account.token, id)).status).toBe(204)
      expect(await usage()).toBe(0)
      expect(await api.objects.keys(`${account.vaultId}/`)).toEqual([])
      const { body } = await api.call('GET', 'records', { token: account.token })
      expect(body.records).toEqual([{ id: recordId, revision: 2, seq: 2, body: tombstone }])
    })

    it('never reserves more than the cap, even in parallel', async () => {
      const small = await startApi({ capBytes: 2_000_000, storage })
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

  it('keeps a file that was uploaded again after it was given up', async () => {
    const id = newId()
    const body = { id, recordId: newId(), chunkCount: 1, partBytes: 1000, record: b64(part(548)) }
    const create = () => api.call('POST', 'uploads', { token: owner.token, body })
    await create()
    await putPart(api, owner.token, id, 0, part(500))
    await api.call('DELETE', `uploads/${id}`, { token: owner.token })
    expect((await create()).status).toBe(204)
    await putPart(api, owner.token, id, 0, part(500))
    await putPart(api, owner.token, id, 'manifest', manifest(100))
    expect((await publish(owner.token, id)).status).toBe(204)
    // A day later, what the first attempt may have left is removed once more.
    await api.db.prepare('UPDATE purges SET not_before = 0').run()
    const worker = await api.mf.getWorker()
    for (let run = 0; run < 4; run++) await worker.scheduled({ cron: '17 * * * *' })
    const read = await api.call('GET', `files/${id}/parts/0`, { token: owner.token })
    expect(new Uint8Array(read.bytes)).toEqual(part(500))
  })

  it('cleans up expired state and abandoned uploads, and nothing else', async () => {
    const kept = await storeFile(owner.token)
    const abandoned = await createUpload(api, owner.token)
    await putPart(api, owner.token, abandoned.id, 0, part(500))
    const folder = await api.objects.folder(abandoned.id)
    expect(await api.objects.keys(folder)).toHaveLength(1)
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
    expect(await api.objects.keys(folder)).toEqual([])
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

  it('keeps nothing in the bucket that helps to open it', async () => {
    const account = await enroll(api)
    await storeFile(account.token)
    const keys = await api.objects.keys()
    expect(keys.length).toBeGreaterThan(3)
    for (const key of keys) {
      // Two random identifiers and a position. No name, type or date.
      expect(key).toMatch(/^[\w-]{22}\/[\w-]{22}\/(\d{5}|manifest|thumbnail)$/)
      const [m0, m1, m2, version, kind] = await api.objects.read(key)
      expect([m0, m1, m2, version]).toEqual([0x4f, 0x42, 0x53, 1])
      expect(kind).toBe(key.endsWith('manifest') ? 2 : key.endsWith('thumbnail') ? 3 : 1)
    }
    // What wraps a key stays in the database, which the bucket never sees.
    const everything = Buffer.concat(await Promise.all(keys.map((key) => api.objects.read(key))))
    for (const secret of [account.recoveryKey, account.share, account.pinProof]) {
      expect(everything.includes(Buffer.from(secret, 'base64url'))).toBe(false)
    }
    if (storage === 's3') {
      const sent = JSON.stringify(api.s3.requests.map(({ url, headers }) => [url, [...headers]]))
      expect(sent).not.toContain(S3.secretAccessKey)
      expect(sent).not.toContain(account.token)
    }
  })
}
