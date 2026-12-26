import { createHash, randomBytes } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { FakeS3 } from '../../../tests/support/s3'
import { type Bytes, toBase64Url } from '../src/bytes'
import { cleanName, type ImportProgress } from '../src/engine'
import { ObscuraError } from '../src/errors'
import { importSecret, unwrapVaultKeyForDevice } from '../src/keys'
import type { StreamReply } from '../src/stream'
import { CHUNK, cheapPinKey, Device, digits, type Exchange, THUMBNAIL, WIDTH } from './device'

const PIN = '493817'
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

async function newDevice() {
  // Three entries per page: every listing here is one that takes several requests.
  const storage = new FakeS3({ page: 3 })
  const device = new Device(storage)
  return { device, storage, phrase: await device.create(PIN) }
}

/** Requests by what they are for. */
const isPart = ({ method, path }: Exchange) => method === 'PUT' && path.includes('/files/')
const isPublish = ({ method, path }: Exchange) => method === 'PUT' && path.endsWith('.1')
const isRecordList = ({ path }: Exchange) => /^\?.*prefix=[\w-]+%2Frecords%2F(&|$)/.test(path)

/** Names of the objects that belong to items, without the vault's identifier. */
const objects = (storage: FakeS3) =>
  [...storage.objects.keys()].filter((key) => key.includes('/')).map((key) => key.slice(23))
const recordKey = (device: Device, id: string, revision: number) =>
  `${toBase64Url(device.stored?.vaultId as Bytes)}/records/${id}.${revision}`

const progressOf = (device: Device) =>
  device.events.filter((event): event is ImportProgress => event.type === 'import')

describe('round trip', () => {
  it('returns every original byte after lock and unlock', async () => {
    const { device } = await newDevice()
    const files = [1, CHUNK - 1, CHUNK, CHUNK + 1, 10 * CHUNK + 12_345].map((n) => randomBytes(n))
    for (const [index, data] of files.entries()) await device.import(data, `IMG_${index}.HEIC`)
    device.lock()
    await expect(device.engine.library()).rejects.toMatchObject({ code: 'locked' })
    await device.unlock(PIN)
    const { items, unfinished, damaged } = await device.engine.library()
    expect([items.length, unfinished.length, damaged]).toEqual([5, 0, 0])
    for (const item of items) {
      const original = files[Number(item.name[4])] as Buffer
      expect(item.size).toBe(original.length)
      const { blob, digest } = await device.engine.readFile(item.fileId)
      expect(digest).toBe(sha(original))
      expect(sha(Buffer.from(await blob.arrayBuffer()))).toBe(sha(original))
      const thumbnail = Buffer.from(await device.engine.thumbnail(item.fileId))
      expect(thumbnail.subarray(0, THUMBNAIL.length)).toEqual(THUMBNAIL)
    }
  })

  it('compresses only when it helps, and restores the exact bytes', async () => {
    const { device } = await newDevice()
    const bitmap = Buffer.alloc(3 * CHUNK + 7)
    randomBytes(CHUNK).copy(bitmap, CHUNK)
    const { fileId } = await device.import(bitmap, 'scan.bmp', 'image/bmp')
    const { usedBytes } = await device.engine.vaultStatus()
    expect(usedBytes).toBeLessThan(2 * CHUNK)
    expect(await device.read(fileId)).toEqual(bitmap)
  })
})

describe('enrollment over a bad connection', () => {
  const isHeader = ({ method, path }: Exchange) => method === 'PUT' && path === 'vault'

  it('can be repeated when the request never arrived', async () => {
    const device = new Device(new FakeS3())
    device.intercept = (exchange, forward) =>
      isHeader(exchange) ? Promise.reject(new TypeError('network')) : forward()
    await expect(device.create(PIN)).rejects.toMatchObject({ code: 'offline' })
    expect(await device.engine.status()).toEqual({ enrolled: false })
    device.intercept = (_, forward) => forward()
    await device.engine.submitEnrollment()
    device.lock()
    await device.unlock(PIN)
    expect((await device.engine.library()).items).toEqual([])
  })

  it('can be repeated when only the response was lost', async () => {
    const device = new Device(new FakeS3())
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (isHeader(exchange)) throw new TypeError('network')
      return response
    }
    await expect(device.create(PIN)).rejects.toMatchObject({ code: 'offline' })
    device.intercept = (_, forward) => forward()
    await device.engine.submitEnrollment()
    device.lock()
    await device.unlock(PIN)
  })

  it('leaves the previous enrollment working until the new one is complete', async () => {
    const { device, phrase } = await newDevice()
    const before = device.stored
    device.lock()
    device.intercept = () => Promise.reject(new TypeError('network'))
    await expect(device.recover(phrase, '862540')).rejects.toMatchObject({
      code: 'storage_unreachable',
    })
    device.intercept = (_, forward) => forward()
    await device.engine.beginRecover(device.settings, phrase)
    expect(device.stored).toBe(before)
    await device.unlock(PIN)
  })
})

describe('the storage at setup', () => {
  it('never replaces a vault that is there', async () => {
    const { storage } = await newDevice()
    const header = storage.objects.get('vault')
    await expect(new Device(storage).create(PIN)).rejects.toMatchObject({ code: 'vault_exists' })
    // Two devices at the same time: the condition of the request decides.
    const empty = new FakeS3()
    const late = new Device(empty)
    late.intercept = async (exchange, forward) => {
      if (exchange.method === 'PUT' && exchange.path === 'vault') {
        empty.objects.set('vault', header as Buffer)
      }
      return forward()
    }
    await expect(late.create(PIN)).rejects.toMatchObject({ code: 'vault_exists' })
    expect(empty.objects.get('vault')).toBe(header)
  })

  it('may be one that does not know the condition', async () => {
    const storage = new FakeS3()
    storage.before = async ({ headers }) =>
      headers.has('if-none-match') ? new Response(null, { status: 501 }) : undefined
    const device = new Device(storage)
    await device.create(PIN)
    expect(storage.objects.has('vault')).toBe(true)
  })

  it('says what is wrong with an access key before anything else happens', async () => {
    const storage = new FakeS3()
    const device = new Device(storage)
    const right = device.settings
    device.settings = { ...right, secretAccessKey: 'wrong' }
    await expect(device.create(PIN)).rejects.toMatchObject({ code: 'storage_rejected' })
    device.settings = right
    storage.before = async ({ method }) =>
      method === 'PUT' ? new Response(null, { status: 403 }) : undefined
    await expect(device.create(PIN)).rejects.toMatchObject({ code: 'storage_rejected' })
    storage.before = async () =>
      new Response('<Error><Code>RequestTimeTooSkewed</Code></Error>', { status: 403 })
    await expect(device.create(PIN)).rejects.toMatchObject({ code: 'clock_wrong' })
    for (const url of [
      'http://example.com/b',
      'https://u:p@example.com/b',
      'https://e.com/?a',
      '',
    ]) {
      device.settings = { ...right, url }
      await expect(device.create(PIN)).rejects.toMatchObject({ code: 'storage_unreachable' })
    }
    expect(device.stored).toBeUndefined()
    expect(storage.objects.size).toBe(0)
  })

  it('has to hold a vault to recover one', async () => {
    const { phrase } = await newDevice()
    await expect(new Device(new FakeS3()).recover(phrase, PIN)).rejects.toMatchObject({
      code: 'vault_missing',
    })
  })
})

describe('encrypting first', () => {
  /** Lets `count` parts through, then loses the connection for good. */
  const breakAfter = (device: Device, count: number) => {
    let sent = 0
    device.intercept = async (exchange, forward) => {
      if (!isPart(exchange)) return forward()
      if (++sent > count) throw new TypeError('Load failed')
      return forward()
    }
  }
  const heal = (device: Device) => {
    device.intercept = (_, forward) => forward()
  }

  it('needs no network, and the item can be used at once', async () => {
    const { device } = await newDevice()
    device.traffic.length = 0
    const data = randomBytes(3 * CHUNK + 5)
    const item = await device.seal(data, 'clip.mov', 'video/quicktime')
    expect(item).toMatchObject({ name: 'clip.mov', onlyHere: true, width: WIDTH })
    expect(sha(await device.read(item.fileId))).toBe(sha(data))
    const thumbnail = Buffer.from(await device.engine.thumbnail(item.fileId))
    expect(thumbnail.subarray(0, THUMBNAIL.length)).toEqual(THUMBNAIL)
    expect(device.traffic).toEqual([])
    const phases = new Set(progressOf(device).map(({ phase }) => phase))
    expect([...phases]).toEqual(['sealing'])

    const { items, unfinished } = await device.engine.library()
    expect(items).toEqual([item])
    expect(unfinished).toEqual([])
  })

  it('finishes after a lock without the original, sending only what is missing', async () => {
    const { device } = await newDevice()
    const data = randomBytes(12 * CHUNK + 99)
    const { fileId } = await device.seal(data, 'clip.mov', 'video/quicktime')
    breakAfter(device, 5)
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'offline' })
    heal(device)
    device.lock()
    await device.unlock(PIN)

    const before = await device.engine.library()
    expect(before.unfinished).toEqual([])
    expect(before.items).toMatchObject([{ fileId, name: 'clip.mov', onlyHere: true }])
    expect(sha(await device.read(fileId))).toBe(sha(data))

    device.events.length = 0
    expect(await device.engine.upload(fileId)).toBe(true)
    const last = progressOf(device).at(-1) as ImportProgress
    expect(last).toMatchObject({ phase: 'uploading', skippedChunks: 5, uploadedChunks: 8 })
    expect(last.doneBytes).toBe(last.totalBytes)
    expect([device.outbox.list.size, device.outbox.parts.size]).toEqual([0, 0])
    expect((await device.engine.library()).items).toMatchObject([{ fileId, onlyHere: false }])
    expect(sha(await device.read(fileId))).toBe(sha(data))
  })

  it('uploads with no key in reach', async () => {
    const { device } = await newDevice()
    const data = randomBytes(2 * CHUNK)
    const { fileId } = await device.seal(data)
    const spies = (['encrypt', 'decrypt', 'deriveKey', 'deriveBits', 'unwrapKey'] as const)
      // The memory of the vault is sealed after the upload, not during it.
      .map((name) => vi.spyOn(crypto.subtle, name))
    let used = 0
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (isPublish(exchange)) {
        used = spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0)
      }
      return response
    }
    try {
      await device.engine.library()
      for (const spy of spies) spy.mockClear()
      await device.engine.upload(fileId)
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
    expect(used).toBe(0)
    heal(device)
    expect(sha(await device.read(fileId))).toBe(sha(data))
  })

  it('names an import whose encryption was interrupted, and forgets it on request', async () => {
    const { device } = await newDevice()
    const file = new Blob([randomBytes(9 * CHUNK)])
    const source = { file, name: 'a.mov', mime: 'video/quicktime', createdMs: 1 }
    const details = { width: 0, height: 0, durationMs: 0 }
    const fileId = await device.engine.createImport(source)
    const abort = new AbortController()
    const write = device.outbox.write
    device.outbox.write = async (...args) => {
      await write(...args)
      if (args[1] === 3) abort.abort()
    }
    await expect(device.engine.seal(fileId, details, abort.signal)).rejects.toMatchObject({
      code: 'cancelled',
    })
    device.outbox.write = write
    device.lock()
    await device.unlock(PIN)
    const { items, unfinished } = await device.engine.library()
    expect(items).toEqual([])
    expect(unfinished).toEqual([{ fileId, name: 'a.mov', size: 9 * CHUNK, place: 'here' }])
    await expect(device.engine.seal(fileId, details)).rejects.toMatchObject({
      code: 'source_unreadable',
    })
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'not_found' })
    await device.engine.cancelImport(fileId)
    expect([device.outbox.list.size, device.outbox.parts.size]).toEqual([0, 0])
    expect((await device.engine.library()).unfinished).toEqual([])
    expect(device.traffic.filter(({ method }) => method === 'PUT').slice(2)).toEqual([])
  })

  it('can repeat an encryption that failed, with the same bytes', async () => {
    const { device } = await newDevice()
    const data = randomBytes(3 * CHUNK)
    const source = { file: new Blob([data]), name: 'a.jpg', mime: 'image/jpeg', createdMs: 1 }
    const details = { width: 0, height: 0, durationMs: 0 }
    const fileId = await device.engine.createImport(source)
    const write = device.outbox.write
    device.outbox.write = async (id, name, part) => {
      if (name === 2) throw new ObscuraError('device_full')
      await write(id, name, part)
    }
    await expect(device.engine.seal(fileId, details)).rejects.toMatchObject({ code: 'device_full' })
    device.outbox.write = write
    const first = await device.outbox.read(fileId, 0)
    await device.engine.seal(fileId, details)
    expect(await device.outbox.read(fileId, 0)).toEqual(first)
    expect(sha(await device.read(fileId))).toBe(sha(data))
  })

  it('does not start when the device has no room', async () => {
    const { device } = await newDevice()
    device.outbox.free = 2 * CHUNK
    await expect(device.seal(randomBytes(3 * CHUNK))).rejects.toMatchObject({ code: 'device_full' })
    expect(device.outbox.parts.size).toBe(0)
  })

  it('notices when the browser damaged or lost the local copy', async () => {
    for (const harm of ['damaged', 'lost']) {
      const { device } = await newDevice()
      const { fileId } = await device.seal(randomBytes(3 * CHUNK))
      const part = device.outbox.parts.get(`${fileId}/1`) as Bytes
      if (harm === 'lost') device.outbox.parts.delete(`${fileId}/1`)
      else part[100] = (part[100] as number) ^ 1
      await expect(device.engine.upload(fileId), harm).rejects.toMatchObject({
        code: 'local_copy_damaged',
      })
      expect(device.traffic.filter(isPublish)).toEqual([])
    }
  })

  it('keeps the only copy when the publishing answer was lost, then notices', async () => {
    const { device } = await newDevice()
    const data = randomBytes(CHUNK)
    const { fileId } = await device.seal(data)
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (isPublish(exchange)) throw new TypeError('network')
      return response
    }
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'offline' })
    expect(device.outbox.list.size).toBe(1)
    heal(device)
    expect(await device.engine.upload(fileId)).toBe(true)
    expect(device.outbox.list.size).toBe(0)
    expect(sha(await device.read(fileId))).toBe(sha(data))
  })

  it('keeps the only copy when the storage only claims to have the file', async () => {
    const { device, storage } = await newDevice()
    const { fileId } = await device.seal(randomBytes(3 * CHUNK))
    // It answers that all is well and keeps nothing.
    storage.before = async ({ method }) => (method === 'PUT' ? new Response(null) : undefined)
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'incomplete' })
    // It lists what it does not have, as someone would who wants the copy gone.
    storage.before = async () => undefined
    const [entry] = device.outbox.list.values()
    for (const revision of [1, 2, 3]) {
      const key = recordKey(device, entry?.recordId as string, revision)
      storage.objects.set(key, randomBytes(620))
    }
    device.intercept = async (exchange, forward) =>
      isPublish(exchange) ? new Response(null) : forward()
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'integrity' })
    expect(device.outbox.list.size).toBe(1)
    // None of that keeps an honest storage from getting it.
    heal(device)
    expect(await device.engine.upload(fileId)).toBe(true)
    expect((await device.engine.library()).items).toMatchObject([{ fileId, onlyHere: false }])
  })

  it('sends a part again if the storage holds something of another size', async () => {
    const { device, storage } = await newDevice()
    const data = randomBytes(4 * CHUNK)
    const { fileId } = await device.seal(data)
    breakAfter(device, 2)
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'offline' })
    heal(device)
    const [first] = objects(storage).filter((key) => key.endsWith('/00000'))
    const vaultId = toBase64Url(device.stored?.vaultId as Bytes)
    storage.objects.set(`${vaultId}/${first}`, randomBytes(100))
    await device.engine.upload(fileId)
    expect(sha(await device.read(fileId))).toBe(sha(data))
  })

  it('does not publish what the storage lost during the upload', async () => {
    const { device, storage } = await newDevice()
    const { fileId } = await device.seal(randomBytes(3 * CHUNK))
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (isPart(exchange) && exchange.path.endsWith('/manifest')) {
        for (const key of storage.objects.keys()) {
          if (key.endsWith('/00001')) storage.objects.delete(key)
        }
      }
      return response
    }
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'incomplete' })
    expect(device.traffic.filter(isPublish)).toEqual([])
    heal(device)
    expect(await device.engine.upload(fileId)).toBe(true)
  })

  it('removes its copy after a lock between the publishing and that', async () => {
    const { device } = await newDevice()
    const data = randomBytes(2 * CHUNK)
    const { fileId } = await device.seal(data)
    const { remove } = device.outbox
    device.outbox.remove = async () => {
      throw new Error('terminated')
    }
    await expect(device.engine.upload(fileId)).rejects.toThrow()
    device.outbox.remove = remove
    device.lock()
    await device.unlock(PIN)
    expect((await device.engine.library()).items).toMatchObject([{ fileId, onlyHere: false }])
    expect([device.outbox.list.size, device.outbox.parts.size]).toEqual([0, 0])
    expect(sha(await device.read(fileId))).toBe(sha(data))
  })

  it('drops an item that another device deleted before this one knew it was stored', async () => {
    const { device, storage, phrase } = await newDevice()
    const { fileId } = await device.seal(randomBytes(CHUNK))
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (isPublish(exchange)) throw new TypeError('network')
      return response
    }
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'offline' })
    heal(device)
    const other = new Device(storage)
    await other.recover(phrase, '862540')
    await other.engine.library()
    await other.engine.deleteFile(fileId)
    expect(await device.engine.upload(fileId)).toBe(false)
    expect(device.outbox.parts.size).toBe(0)
    expect(await device.engine.library()).toMatchObject({ items: [], missing: [], returned: [] })
  })

  it('stays removed when it is given up during its encryption', async () => {
    const { device } = await newDevice()
    const source = { file: new Blob([randomBytes(3 * CHUNK)]), name: 'a', mime: 'image/jpeg' }
    const details = { width: 0, height: 0, durationMs: 0 }
    // By another tab, which this one does not hear about.
    const fileId = await device.engine.createImport({ ...source, createdMs: 1 })
    const { write } = device.outbox
    device.outbox.write = async (id, name, part) => {
      if (name === 'manifest') await device.outbox.remove(id)
      await write(id, name, part)
    }
    await expect(device.engine.seal(fileId, details)).rejects.toMatchObject({ code: 'not_found' })
    expect([device.outbox.list.size, device.outbox.parts.size]).toEqual([0, 0])
    device.outbox.write = write
    // By the user, when all of it is written already.
    const late = await device.engine.createImport({ ...source, createdMs: 1 })
    await device.engine.seal(late, details)
    await device.engine.cancelImport(late)
    expect([device.outbox.list.size, device.outbox.parts.size]).toEqual([0, 0])
    expect((await device.engine.library()).items).toEqual([])
  })

  it('survives a connection that drops requests and responses', async () => {
    const { device } = await newDevice()
    const data = randomBytes(20 * CHUNK + 1)
    let count = 0
    device.intercept = async (_, forward) => {
      count++
      if (count % 4 === 1) throw new TypeError('Load failed')
      const response = await forward()
      if (count % 4 === 3) throw new TypeError('Load failed')
      return response
    }
    const { fileId } = await device.import(data)
    heal(device)
    expect(sha(await device.read(fileId))).toBe(sha(data))
  })

  it('deletes an item in every stage of its upload', async () => {
    const { device, storage } = await newDevice()
    const left = async () => {
      // The remains go in the background.
      await vi.waitFor(() =>
        expect(objects(storage).filter((key) => !key.endsWith('.2'))).toEqual([]),
      )
      return [device.outbox.parts.size, (await device.engine.library()).items.length]
    }
    // Never announced: the storage is not even asked.
    const first = await device.seal(randomBytes(CHUNK))
    device.traffic.length = 0
    await device.engine.deleteFile(first.fileId)
    expect(device.traffic).toEqual([])
    expect(await left()).toEqual([0, 0])

    // In the middle: the deletion ends the upload by itself.
    const second = await device.seal(randomBytes(8 * CHUNK))
    let deletion: Promise<void> | undefined
    device.intercept = async (exchange, forward) => {
      if (isPart(exchange)) deletion ??= device.engine.deleteFile(second.fileId)
      return forward()
    }
    await expect(device.engine.upload(second.fileId)).rejects.toMatchObject({ code: 'cancelled' })
    await deletion
    heal(device)
    expect(await left()).toEqual([0, 0])

    // Published, but this device never heard of it.
    const third = await device.seal(randomBytes(CHUNK))
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (isPublish(exchange)) throw new TypeError('network')
      return response
    }
    await expect(device.engine.upload(third.fileId)).rejects.toMatchObject({ code: 'offline' })
    heal(device)
    await device.engine.deleteFile(third.fileId)
    expect(await left()).toEqual([0, 0])
  })

  it('shows another device what is unfinished, and lets it give that up', async () => {
    const { device, storage, phrase } = await newDevice()
    const data = randomBytes(4 * CHUNK)
    const { fileId } = await device.seal(data, 'b.mov', 'video/quicktime')
    breakAfter(device, 2)
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'offline' })
    heal(device)
    const other = new Device(storage)
    await other.recover(phrase, '862540')
    const library = await other.engine.library()
    expect(library.items).toEqual([])
    expect(library.unfinished).toMatchObject([{ fileId, name: 'b.mov', place: 'elsewhere' }])
    await other.engine.cancelImport(fileId)
    expect((await other.engine.library()).unfinished).toEqual([])
    await vi.waitFor(() => expect(objects(storage)).toEqual([expect.stringMatching(/\.3$/)]))
    // The device that has the encrypted copy starts over, under a new name.
    expect(await device.engine.upload(fileId)).toBe(true)
    const after = await other.engine.library()
    expect(after).toMatchObject({ items: [{ fileId }], unfinished: [], missing: [], damaged: 0 })
    expect(sha(await other.read(fileId))).toBe(sha(data))
  })

  // The two devices do not know of each other. In whatever order their requests
  // arrive, the item must be complete in the end, or still be on its device.
  it('loses nothing when an import is given up while it is being published', async () => {
    const steps = [0, 1, 2, 3, 4, 5, 6, 7]
    for (const step of steps) {
      const { device, storage, phrase } = await newDevice()
      const data = randomBytes(2 * CHUNK)
      const { fileId } = await device.seal(data)
      breakAfter(device, 1)
      await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'offline' })
      heal(device)
      const other = new Device(storage)
      await other.recover(phrase, '862540')
      expect((await other.engine.library()).unfinished).toHaveLength(1)

      // The other device acts just before the nth request from the end of the upload.
      let published = false
      let count = 0
      let cancelled: Promise<void> | undefined
      device.intercept = async (exchange, forward) => {
        published ||= isPart(exchange)
        if (published && count++ === step) {
          cancelled = other.engine.cancelImport(fileId)
          await cancelled
        }
        return forward()
      }
      expect(await device.engine.upload(fileId), `step ${step}`).toBe(true)
      heal(device)
      await cancelled
      for (const viewer of [device, other]) {
        await vi.waitFor(async () => {
          const library = await viewer.engine.library()
          expect(library, `step ${step}`).toMatchObject({
            items: [{ fileId, onlyHere: false }],
            unfinished: [],
            missing: [],
            returned: [],
            damaged: 0,
          })
        })
        expect(sha(await viewer.read(fileId)), `step ${step}`).toBe(sha(data))
      }
    }
  })

  it('loses nothing when publishing overtakes a cancellation', async () => {
    for (const step of [0, 1, 2, 3]) {
      const { device, storage, phrase } = await newDevice()
      const data = randomBytes(2 * CHUNK)
      const { fileId } = await device.seal(data)
      breakAfter(device, 1)
      await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'offline' })
      heal(device)
      const other = new Device(storage)
      await other.recover(phrase, '862540')
      await other.engine.library()
      let count = 0
      other.intercept = async (_, forward) => {
        if (count++ === step) expect(await device.engine.upload(fileId)).toBe(true)
        return forward()
      }
      await other.engine.cancelImport(fileId)
      if (count <= step) expect(await device.engine.upload(fileId)).toBe(true)
      heal(other)
      await vi.waitFor(async () => {
        const library = await other.engine.library()
        expect(library.items, `step ${step}`).toMatchObject([{ fileId }])
      })
      expect(sha(await other.read(fileId)), `step ${step}`).toBe(sha(data))
    }
  })

  it('leaves the imports of another vault in this browser alone', async () => {
    const { device } = await newDevice()
    const { fileId } = await device.seal(randomBytes(CHUNK))
    const { device: other } = await newDevice()
    const [entry] = await device.outbox.entries()
    await other.outbox.add(entry as NonNullable<typeof entry>)
    const { items, unfinished, damaged } = await other.engine.library()
    expect([items.length, unfinished.length, damaged]).toEqual([0, 0, 0])
    expect(other.outbox.list.has(fileId)).toBe(true)
  })
})

describe('the memory of this device', () => {
  const reload = async (device: Device) => {
    device.lock()
    await device.unlock(PIN)
    return device.engine.library()
  }

  it('notices files that the storage leaves out, also after a lock', async () => {
    const { device, storage } = await newDevice()
    await device.import(randomBytes(100), 'a.heic')
    const hidden = await device.import(randomBytes(100), 'b.heic')
    const key = recordKey(device, hidden.id, 1)
    const record = storage.objects.get(key) as Buffer
    storage.objects.delete(key)
    const { items, missing, returned, damaged } = await reload(device)
    expect(items.map(({ name }) => name)).toEqual(['a.heic'])
    expect(missing).toMatchObject([{ id: hidden.id, name: 'b.heic' }])
    expect([returned.length, damaged]).toEqual([0, 0])
    // Looking again does not make it forget.
    expect((await reload(device)).missing).toHaveLength(1)
    storage.objects.set(key, record)
    expect(await reload(device)).toMatchObject({ missing: [], items: [{}, {}] })
  })

  it('does not take the word of the storage for a deletion', async () => {
    const { device, storage } = await newDevice()
    const item = await device.import(randomBytes(100), 'a.heic')
    const other = await device.import(randomBytes(100), 'b.heic')
    await device.engine.deleteFile(other.fileId)
    expect(await device.engine.library()).toMatchObject({ missing: [], items: [{ id: item.id }] })
    const proof = storage.objects.get(recordKey(device, other.id, 2)) as Buffer
    const record = storage.objects.get(recordKey(device, item.id, 1)) as Buffer
    for (const claim of [proof, randomBytes(36), Buffer.alloc(0)]) {
      for (const revision of [2, 3]) {
        storage.objects.set(recordKey(device, item.id, revision), claim)
        // Next to the real record a false proof changes nothing, and removes nothing.
        expect((await device.engine.library()).items).toMatchObject([{ name: 'a.heic' }])
        await device.engine.vaultStatus()
        expect((await device.read(item.fileId)).length).toBe(100)
        storage.objects.delete(recordKey(device, item.id, 1))
        expect((await device.engine.library()).missing).toMatchObject([{ name: 'a.heic' }])
        storage.objects.set(recordKey(device, item.id, 1), record)
        storage.objects.delete(recordKey(device, item.id, revision))
      }
    }
  })

  it('notices a deleted file that comes back, and does not show it', async () => {
    const { device, storage } = await newDevice()
    const { id, fileId } = await device.import(randomBytes(100), 'secret.heic')
    const old = new Map(storage.objects)
    await device.engine.deleteFile(fileId)
    expect(await device.engine.library()).toMatchObject({ items: [], returned: [], damaged: 0 })
    await vi.waitFor(() => expect(objects(storage)).toHaveLength(1))
    storage.objects.clear()
    for (const [key, object] of old) storage.objects.set(key, object)
    const { items, returned } = await reload(device)
    expect(items).toEqual([])
    expect(returned).toMatchObject([{ id, name: 'secret.heic' }])
    // The owner went back to a backup of the storage on purpose.
    await device.engine.acceptChanges()
    expect(await reload(device)).toMatchObject({ items: [{ id }], returned: [], missing: [] })
  })

  it('accepts a loss when the owner says so', async () => {
    const { device, storage } = await newDevice()
    const { id } = await device.import(randomBytes(100), 'a.heic')
    storage.objects.delete(recordKey(device, id, 1))
    expect((await device.engine.library()).missing).toHaveLength(1)
    await device.engine.acceptChanges()
    expect((await reload(device)).missing).toEqual([])
  })

  it('takes deletions by another device of the owner as they are', async () => {
    const { device, storage, phrase } = await newDevice()
    const { fileId } = await device.import(randomBytes(100))
    const other = new Device(storage)
    await other.recover(phrase, '862540')
    await other.engine.library()
    await other.engine.deleteFile(fileId)
    expect(await device.engine.library()).toMatchObject({ items: [], missing: [], damaged: 0 })
  })

  it('raises no false alarm for changes while the library loads', async () => {
    const { device } = await newDevice()
    const doomed = await device.import(randomBytes(100), 'old.heic')
    const added = await device.seal(randomBytes(100), 'new.heic')
    let changes: Promise<unknown> | undefined
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (isRecordList(exchange) && !changes) {
        changes = device.engine.upload(added.fileId)
        await changes
        await device.engine.deleteFile(doomed.fileId)
      }
      return response
    }
    const { items, missing, returned } = await device.engine.library()
    expect(items.map(({ name }) => name)).toEqual(['new.heic'])
    expect([missing, returned]).toEqual([[], []])
    device.intercept = (_, forward) => forward()
    expect(await device.engine.library()).toMatchObject({ missing: [], returned: [] })
  })

  it('is never replaced by an empty one because it could not be read', async () => {
    const { device, storage } = await newDevice()
    const hidden = await device.import(randomBytes(100), 'a.heic')
    storage.objects.delete(recordKey(device, hidden.id, 1))
    device.memoryFails = true
    device.lock()
    await device.unlock(PIN)
    await expect(device.engine.library()).rejects.toThrow()
    device.memoryFails = false
    expect((await device.engine.library()).missing).toMatchObject([{ id: hidden.id }])
  })

  it('starts again when the browser damaged it, and opens for this vault only', async () => {
    const { device } = await newDevice()
    await device.import(randomBytes(100), 'a.heic')
    const { device: other } = await newDevice()
    other.memory = device.memory
    expect(await reload(other)).toMatchObject({ missing: [], damaged: 0 })
    device.memory = randomBytes(80)
    expect(await reload(device)).toMatchObject({ items: [{}], missing: [], damaged: 0 })
  })
})

describe('hostile storage', () => {
  it('rejects corrupted, missing, duplicated, reordered and cross-file chunks', async () => {
    const { device, storage } = await newDevice()
    const data = randomBytes(4 * CHUNK)
    const { id, fileId } = await device.import(data)
    const other = await device.import(data, 'other.heic')
    const vaultId = toBase64Url(device.stored?.vaultId as Bytes)
    const prefix = `${vaultId}/files/${id}/`
    const otherPrefix = `${vaultId}/files/${other.id}/`
    const key = (index: number) => `${prefix}0000${index}`
    const read = (name: string) => storage.objects.get(name) as Buffer
    const write = (name: string, bytes: Buffer) => storage.objects.set(name, bytes)
    const originals = [0, 1, 2, 3].map((index) => read(key(index)))
    const restore = () => originals.map((bytes, index) => write(key(index), bytes))
    const flipped = Buffer.from(originals[1] as Buffer)
    flipped[5000] = (flipped[5000] as number) ^ 1

    const attacks: Record<string, () => unknown> = {
      corrupted: () => write(key(1), flipped),
      truncated: () => write(key(1), (originals[1] as Buffer).subarray(0, -1)),
      duplicated: () => write(key(1), originals[0] as Buffer),
      reordered: () => {
        write(key(1), originals[2] as Buffer)
        write(key(2), originals[1] as Buffer)
      },
      'cross-file': () => write(key(1), read(key(1).replace(prefix, otherPrefix))),
      'manifest swapped': () => write(`${prefix}manifest`, read(`${otherPrefix}manifest`)),
    }
    const manifest = read(`${prefix}manifest`)
    for (const [name, attack] of Object.entries(attacks)) {
      attack()
      device.lock()
      await device.unlock(PIN)
      await device.engine.library()
      await expect(device.engine.readFile(fileId), name).rejects.toMatchObject({
        code: 'integrity',
      })
      restore()
      write(`${prefix}manifest`, manifest)
    }
    storage.objects.delete(key(3))
    device.lock()
    await device.unlock(PIN)
    await device.engine.library()
    await expect(device.engine.readFile(fileId)).rejects.toMatchObject({ code: 'not_found' })
    restore()
    expect(sha(await device.read(fileId))).toBe(sha(data))
  })

  it('reports records that were moved or altered', async () => {
    const { device, storage, phrase } = await newDevice()
    const first = await device.import(randomBytes(100), 'a.heic')
    const second = await device.import(randomBytes(100), 'b.heic')
    const record = storage.objects.get(recordKey(device, second.id, 1)) as Buffer
    storage.objects.set(recordKey(device, first.id, 1), record)
    const library = await device.engine.library()
    expect([library.items.length, library.damaged]).toEqual([1, 0])
    expect(library.missing).toMatchObject([{ id: first.id }])
    // Without a memory of the item there is no name for it, but still a warning.
    const other = new Device(storage)
    await other.recover(phrase, '862540')
    const again = await other.engine.library()
    expect([again.items.length, again.missing.length, again.damaged]).toEqual([1, 0, 1])
  })

  it('does not take an unfinished file for a published one', async () => {
    const { device, storage } = await newDevice()
    const { id, fileId } = await device.seal(randomBytes(9 * CHUNK), 'a.mov')
    device.intercept = async (exchange, forward) => {
      if (isPart(exchange)) throw new TypeError('Load failed')
      return forward()
    }
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'offline' })
    await device.outbox.remove(fileId)
    device.lock()
    device.intercept = (_, forward) => forward()
    await device.unlock(PIN)
    // The storage offers the sealed draft of the upload as the finished record.
    const draft = storage.objects.get(recordKey(device, id, 0)) as Buffer
    storage.objects.set(recordKey(device, id, 1), draft)
    const { items, unfinished, damaged } = await device.engine.library()
    expect([items.length, unfinished.length, damaged]).toEqual([0, 0, 1])
  })

  it('lets nobody but the owner have parts removed', async () => {
    const { device, storage } = await newDevice()
    const { id } = await device.import(randomBytes(3 * CHUNK))
    const before = objects(storage)
    // Everything about the item is gone but its parts, and a claim is in its place.
    for (const revision of [2, 3]) {
      const record = storage.objects.get(recordKey(device, id, 1)) as Buffer
      storage.objects.delete(recordKey(device, id, 1))
      storage.objects.set(recordKey(device, id, revision), randomBytes(36))
      await device.engine.library()
      await device.engine.vaultStatus()
      await device.engine.vaultStatus()
      storage.objects.delete(recordKey(device, id, revision))
      storage.objects.set(recordKey(device, id, 1), record)
    }
    expect(objects(storage).sort()).toEqual(before.sort())
  })
})

describe('the storage', () => {
  it('is asked for each record only once', async () => {
    const { device, storage } = await newDevice()
    for (const name of ['a', 'b', 'c', 'd']) await device.import(randomBytes(100), `${name}.heic`)
    const fetched = () =>
      device.traffic.filter(({ method, path }) => method === 'GET' && /^[^?]+\.\d$/.test(path))
        .length
    await device.engine.library()
    device.lock()
    await device.unlock(PIN)
    device.traffic.length = 0
    expect((await device.engine.library()).items).toHaveLength(4)
    expect(fetched()).toBe(0)
    // The copies are sealed and belong to their names, so a mix-up is noticed.
    const [first, second] = [...device.records] as [[string, Bytes], [string, Bytes]]
    device.records.set(first[0], second[1])
    expect((await device.engine.library()).missing).toHaveLength(1)
    expect(device.records.has(first[0])).toBe(false)
    expect((await device.engine.library()).items).toHaveLength(4)
    expect(storage.objects.size).toBeGreaterThan(4)
  })

  it('takes no more than the limit', async () => {
    const storage = new FakeS3()
    const device = new Device(storage)
    device.settings = { ...device.settings, capBytes: 10 * CHUNK }
    await device.create(PIN)
    const first = await device.import(randomBytes(6 * CHUNK))
    const { fileId } = await device.seal(randomBytes(6 * CHUNK))
    device.traffic.length = 0
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'storage_full' })
    expect(device.traffic.filter(({ method }) => method === 'PUT')).toEqual([])
    const { usedBytes, capBytes, credentialSyncable } = await device.engine.vaultStatus()
    expect(usedBytes).toBeGreaterThan(6 * CHUNK)
    expect([capBytes, credentialSyncable]).toEqual([10 * CHUNK, true])
    // Room that a deletion makes can be used at once.
    await device.engine.deleteFile(first.fileId)
    await vi.waitFor(async () => expect(await device.engine.upload(fileId)).toBe(true))
  })

  it('may refuse to delete: items stay hidden, and the app does not keep trying', async () => {
    const { device, storage } = await newDevice()
    const first = await device.import(randomBytes(2 * CHUNK))
    const second = await device.import(randomBytes(2 * CHUNK))
    storage.mayDelete = false
    for (const { fileId } of [first, second]) await device.engine.deleteFile(fileId)
    await device.engine.vaultStatus()
    expect(await device.engine.library()).toMatchObject({ items: [], damaged: 0, returned: [] })
    const removals = () => device.traffic.filter(({ method }) => method === 'DELETE').length
    const before = removals()
    await device.engine.library()
    await device.engine.vaultStatus()
    expect(removals()).toBe(before)
    // With a key that may, the rest goes at the next look.
    storage.mayDelete = true
    device.lock()
    await device.unlock(PIN)
    await device.engine.library()
    await vi.waitFor(() => expect(objects(storage)).toHaveLength(2))
  })

  it('clears away the parts that arrive after a deletion', async () => {
    const { device, storage } = await newDevice()
    const { id, fileId } = await device.import(randomBytes(CHUNK))
    const parts = [...storage.objects].filter(([key]) => key.includes('/files/'))
    await device.engine.deleteFile(fileId)
    await vi.waitFor(() => expect(objects(storage)).toHaveLength(1))
    for (const [key, part] of parts) storage.objects.set(key, part)
    await device.engine.vaultStatus()
    await vi.waitFor(() => expect(objects(storage)).toEqual([`records/${id}.2`]))
  })

  it('can get another access key, which has to work first', async () => {
    const { device, storage } = await newDevice()
    await device.import(randomBytes(100))
    const { accessKeyId, secretAccessKey } = device.settings
    const before = device.stored?.storage
    await expect(device.engine.replaceAccessKey(accessKeyId, 'wrong')).rejects.toMatchObject({
      code: 'storage_rejected',
    })
    expect(device.stored?.storage).toBe(before)
    await device.engine.replaceAccessKey(accessKeyId, secretAccessKey)
    expect(device.stored?.storage).not.toEqual(before)
    expect((await device.engine.library()).items).toHaveLength(1)
    device.lock()
    await device.unlock(PIN)
    expect((await device.engine.library()).items).toHaveLength(1)
    expect(storage.objects.has('vault')).toBe(true)
  })
})

describe('unlock', () => {
  it('needs every factor', async () => {
    const { device } = await newDevice()
    device.lock()
    await expect(device.unlock('111222')).rejects.toMatchObject({
      code: 'pin_incorrect',
      attempts: { remaining: 9 },
    })
    await expect(
      device.unlock(PIN, (prf) => {
        prf[0] = (prf[0] as number) ^ 1
        return prf
      }),
    ).rejects.toMatchObject({ code: 'pin_incorrect' })

    const stored = device.stored as NonNullable<typeof device.stored>
    const otherKey = await crypto.subtle.generateKey(
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign'],
    )
    device.stored = { ...stored, deviceKey: otherKey }
    await expect(device.unlock(PIN)).rejects.toMatchObject({ code: 'pin_incorrect' })
    device.stored = stored
    await device.unlock(PIN)
  })

  it('needs no network', async () => {
    const { device } = await newDevice()
    device.lock()
    device.traffic.length = 0
    device.intercept = () => Promise.reject(new TypeError('network'))
    expect(await device.unlock(PIN)).toEqual({ failuresBefore: 0 })
    expect(device.traffic).toEqual([])
  })

  it('leaves nothing to test PINs with to someone who lacks only the passkey', async () => {
    const { device } = await newDevice()
    const stored = device.stored as NonNullable<typeof device.stored>
    const { deviceKey, enrollmentId, salt, credentialId, prfSalt, vaultId, wrappedVaultKey } =
      stored
    const pinKey = cheapPinKey(digits(PIN), salt)
    // The right PIN, the salt and the device key, with what one might guess for the rest.
    const opens = async (prf: Bytes) => {
      const message = Buffer.concat([
        Buffer.from('obscura/v1/device/pin-binding'),
        enrollmentId,
        pinKey,
      ])
      const boundPin = Buffer.from(await crypto.subtle.sign('HMAC', deviceKey, message))
      const key = await crypto.subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt,
          info: Buffer.from('obscura/v1/device/wrap'),
        },
        await importSecret(Uint8Array.from(Buffer.concat([boundPin, prf]))),
        { name: 'AES-GCM', length: 256 },
        false,
        ['unwrapKey'],
      )
      return unwrapVaultKeyForDevice(key, vaultId, enrollmentId, wrappedVaultKey).then(
        () => true,
        () => false,
      )
    }
    expect(await opens(new Uint8Array(0))).toBe(false)
    expect(await opens(new Uint8Array(32))).toBe(false)
    expect(await opens(await device.prf(credentialId, prfSalt))).toBe(true)
  })

  it('forgets an abandoned recovery before it takes a PIN', async () => {
    const { device, phrase } = await newDevice()
    await device.import(randomBytes(100))
    device.lock()
    await device.engine.beginRecover(device.settings, phrase)
    await device.unlock(PIN)
    const { items, damaged } = await device.engine.library()
    expect([items.length, damaged]).toEqual([1, 0])
  })

  it('keeps no extractable key in the browser store', async () => {
    const { device } = await newDevice()
    expect(device.stored?.deviceKey.extractable).toBe(false)
    await expect(
      crypto.subtle.exportKey('raw', device.stored?.deviceKey as CryptoKey),
    ).rejects.toThrow()
  })
})

describe('recovery on a clean device', () => {
  it('restores every byte, with a new PIN and passkey', async () => {
    const { device: lost, storage, phrase } = await newDevice()
    const data = randomBytes(3 * CHUNK + 5)
    const { fileId } = await lost.import(data)
    expect(phrase.split(' ')).toHaveLength(24)

    const replacement = new Device(storage)
    await replacement.recover(`  ${phrase.toUpperCase().replaceAll(' ', '\n')} `, '862540')
    expect((await replacement.engine.library()).items).toHaveLength(1)
    expect(sha(await replacement.read(fileId))).toBe(sha(data))
    replacement.lock()
    await replacement.unlock('862540')
  })

  it('refuses a mistyped or foreign phrase', async () => {
    const { storage, phrase } = await newDevice()
    const device = new Device(storage)
    const words = phrase.split(' ')
    const swapped = [words[1], words[0], ...words.slice(2)].join(' ')
    await expect(device.recover(`${phrase} zoo`, PIN)).rejects.toMatchObject({
      code: 'invalid_recovery_phrase',
    })
    await expect(device.recover(swapped, PIN)).rejects.toMatchObject({
      code: expect.stringMatching(/invalid_recovery_phrase|recovery_rejected/),
    })
    const foreign = `${'abandon '.repeat(23)}art`
    await expect(device.recover(foreign, PIN)).rejects.toMatchObject({ code: 'recovery_rejected' })
  })
})

describe('playback ranges', () => {
  async function request(device: Device, token: string, range: string | null) {
    const { port1, port2 } = new MessageChannel()
    const pieces: Buffer[] = []
    const replies: StreamReply[] = []
    const done = new Promise<void>((resolve) => {
      port1.onmessage = ({ data }: MessageEvent<StreamReply>) => {
        replies.push(data)
        if (data.type === 'data') pieces.push(Buffer.from(data.bytes))
        if (data.type === 'end' || data.type === 'error') resolve()
        else if (data.type === 'head' && data.status === 416) resolve()
        else port1.postMessage('pull')
      }
    })
    device.engine.serveStream(token, range, port2)
    await done
    port1.close()
    return { head: replies[0], last: replies.at(-1), body: Buffer.concat(pieces) }
  }

  it('fetch and authenticate only the chunks they need', async () => {
    const { device } = await newDevice()
    const data = randomBytes(30 * CHUNK + 321)
    const { fileId } = await device.import(data, 'clip.mov', 'video/quicktime')
    const token = await device.engine.openStream(fileId, 'play')
    const cases: [string | null, number, number][] = [
      ['bytes=0-1', 0, 2],
      [`bytes=${20 * CHUNK - 10}-${20 * CHUNK + 9}`, 20 * CHUNK - 10, 20 * CHUNK + 10],
      [`bytes=${29 * CHUNK}-`, 29 * CHUNK, data.length],
      ['bytes=-321', data.length - 321, data.length],
      [null, 0, data.length],
    ]
    for (const [range, start, end] of cases) {
      device.traffic.length = 0
      const { head, last, body } = await request(device, token, range)
      expect(head).toMatchObject({ status: range ? 206 : 200, start, end, size: data.length })
      expect(last?.type).toBe('end')
      expect(sha(body)).toBe(sha(data.subarray(start, end)))
      const needed = Math.floor((end - 1) / CHUNK) - Math.floor(start / CHUNK) + 1
      expect(device.traffic.length).toBeLessThanOrEqual(needed)
    }
    for (const range of [`bytes=${data.length}-`, 'bytes=5-2', 'items=0-1', 'bytes=0-1,4-5']) {
      expect((await request(device, token, range)).head).toMatchObject({ status: 416 })
    }
    expect((await request(device, 'unknown', null)).last?.type).toBe('error')
    device.engine.closeStream(token)
    expect((await request(device, token, null)).last?.type).toBe('error')
  })

  it('do not apply to an export, which is served whole and once', async () => {
    const { device } = await newDevice()
    const data = randomBytes(3 * CHUNK + 7)
    const { fileId } = await device.import(data, 'clip.mov', 'video/quicktime')
    const token = await device.engine.openStream(fileId, 'export')
    const outcomes = () =>
      device.events.flatMap((event) => (event.type === 'export' ? [event.outcome] : []))
    expect(outcomes()).toEqual([])
    const { head, body } = await request(device, token, 'bytes=5-9')
    expect(head).toMatchObject({ status: 200, start: 0, end: data.length })
    expect(sha(body)).toBe(sha(data))
    expect((await request(device, token, null)).last?.type).toBe('error')
    expect(outcomes()).toEqual(['started', 'done'])
  })

  it('end an export that nobody asks for more of', async () => {
    const { device } = await newDevice()
    const { fileId } = await device.import(randomBytes(3 * CHUNK), 'clip.mov', 'video/quicktime')
    const token = await device.engine.openStream(fileId, 'export')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { port1, port2 } = new MessageChannel()
      device.engine.serveStream(token, null, port2)
      vi.advanceTimersByTime(3 * 60_000)
      port1.close()
    } finally {
      vi.useRealTimers()
    }
    const outcomes = device.events.flatMap((event) =>
      event.type === 'export' ? [event.outcome] : [],
    )
    expect(outcomes).toEqual(['started', 'cancelled'])
  })

  it('hold a bounded number of decrypted bytes, whatever the file size', async () => {
    const peaks: number[] = []
    for (const chunks of [20, 80]) {
      const { device } = await newDevice()
      const { fileId } = await device.import(randomBytes(chunks * CHUNK), 'c.mp4', 'video/mp4')
      const token = await device.engine.openStream(fileId, 'play')
      await request(device, token, null)
      await device.engine.verifyFile(fileId)
      peaks.push(device.engine.stats().peakBufferedBytes)
    }
    expect(peaks[0]).toBe(peaks[1])
    expect(peaks[0]).toBeLessThanOrEqual(8 * CHUNK)
  })
})

it('never sends or stores anything readable', async () => {
  const { device, storage, phrase } = await newDevice()
  const name = 'Passport scan Miranda.HEIC'
  const marker = 'EXIF-PLAINTEXT-MARKER'
  const data = Buffer.concat([Buffer.from(marker), randomBytes(CHUNK), Buffer.from(marker)])
  // One item in the vault, one that only this device has, one not even encrypted.
  await device.import(data, name)
  await device.seal(data, name)
  await device.engine.createImport({
    file: new Blob([data]),
    name,
    mime: 'image/heic',
    createdMs: 1,
  })
  device.lock()
  await device.unlock(PIN)
  await device.engine.library()
  expect(device.records.size).toBe(1)

  const secrets = [name, 'Passport', marker, THUMBNAIL.toString(), PIN, 'image/heic', String(WIDTH)]
  secrets.push(device.settings.secretAccessKey)
  secrets.push(...phrase.split(' ').map((word) => ` ${word} `))
  const encoded = secrets.flatMap((text) => [text, Buffer.from(text).toString('base64url')])
  const stored: Buffer[] = []
  for (const [key, object] of storage.objects) stored.push(Buffer.from(key), object)
  for (const record of device.records.values()) stored.push(Buffer.from(record))
  stored.push(Buffer.from(device.stored?.storage as Bytes))
  stored.push(Buffer.from(JSON.stringify([...device.outbox.list.values()])))
  for (const part of device.outbox.parts.values()) stored.push(Buffer.from(part))
  stored.push(Buffer.from(device.memory as Bytes))
  const sent = device.traffic.map(({ path, headers, body }) =>
    Buffer.concat([Buffer.from(path + headers), body]),
  )
  expect(sent.length).toBeGreaterThan(10)
  for (const text of encoded) {
    for (const buffer of [...sent, ...stored]) expect(buffer.includes(text), text).toBe(false)
  }
})

it('cleans file names without losing the extension', () => {
  expect(cleanName('a\u0000b\n.mov')).toBe('a_b_.mov')
  expect(cleanName('  ')).toBe('Untitled')
  // Without the replacement this one would be displayed as "holidayexe.jpg".
  expect(cleanName('holiday\u202Egpj.exe')).toBe('holiday_gpj.exe')
  expect(cleanName('../a\\b.jpg')).toBe('.._a_b.jpg')
  const long = cleanName(`${'ä'.repeat(300)}.heic`)
  expect(long.endsWith('ä.heic')).toBe(true)
  expect(Buffer.byteLength(long)).toBeLessThanOrEqual(255)
})
