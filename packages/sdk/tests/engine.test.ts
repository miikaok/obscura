import { createHash, randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { type Api, startApi } from '../../../apps/api/tests/harness'
import { type Bytes, toBase64Url } from '../src/bytes'
import { cleanName, type ImportProgress } from '../src/engine'
import { ObscuraError } from '../src/errors'
import { bindPin } from '../src/keys'
import type { StreamReply } from '../src/stream'
import { CHUNK, cheapPinKey, Device, digits, THUMBNAIL, WIDTH } from './device'

let api: Api
beforeAll(async () => {
  api = await startApi()
})
afterAll(() => api.mf.dispose())

const PIN = '493817'
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

async function newDevice(): Promise<{ device: Device; phrase: string }> {
  const device = new Device(api)
  return { device, phrase: await device.create(PIN) }
}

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
  const isFinish = (url: string) => url.endsWith('enroll/finish')

  it('can be repeated when the request never arrived', async () => {
    const device = new Device(api)
    device.intercept = (exchange, forward) =>
      isFinish(exchange.url) ? Promise.reject(new TypeError('network')) : forward()
    await expect(device.create(PIN)).rejects.toMatchObject({ code: 'offline' })
    device.intercept = (_, forward) => forward()
    await device.engine.submitEnrollment()
    device.lock()
    await device.unlock(PIN)
    expect((await device.engine.library()).items).toEqual([])
  })

  it('is forgotten when the server never heard of it', async () => {
    const device = new Device(api)
    device.intercept = (exchange, forward) =>
      isFinish(exchange.url) ? Promise.reject(new TypeError('network')) : forward()
    await expect(device.create(PIN)).rejects.toMatchObject({ code: 'offline' })
    device.intercept = (_, forward) => forward()
    // The app was closed and opened again.
    device.lock()
    await expect(device.unlock(PIN)).rejects.toMatchObject({ code: 'not_enrolled' })
    expect(await device.engine.status()).toEqual({ enrolled: false })
    await device.create(PIN)
  })

  it('leaves the previous enrollment working when a recovery never arrived', async () => {
    const { device, phrase } = await newDevice()
    const before = device.stored
    device.lock()
    device.intercept = (exchange, forward) =>
      isFinish(exchange.url) ? Promise.reject(new TypeError('network')) : forward()
    for (const pin of ['862540', '862541']) {
      await expect(device.recover(phrase, pin)).rejects.toMatchObject({ code: 'offline' })
      device.lock()
    }
    device.intercept = (_, forward) => forward()
    await device.unlock(PIN)
    expect(device.stored).toEqual(before)
    // Unlocking with the right PIN cost no attempt on the way.
    expect(device.traffic.filter(({ url }) => url.endsWith('/unlock'))).toHaveLength(1)
  })

  it('leaves a working device when only the response was lost', async () => {
    const device = new Device(api)
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (isFinish(exchange.url)) throw new TypeError('network')
      return response
    }
    await expect(device.create(PIN)).rejects.toMatchObject({ code: 'offline' })
    device.intercept = (_, forward) => forward()
    await expect(device.engine.submitEnrollment()).rejects.toMatchObject({
      code: 'ceremony_expired',
    })
    device.lock()
    await device.unlock(PIN)
    expect((await device.engine.library()).items).toEqual([])
    expect(device.stored?.unconfirmed).toBeUndefined()
  })
})

describe('encrypting first', () => {
  /** Lets `count` parts through, then loses the connection for good. */
  const breakAfter = (device: Device, count: number) => {
    let sent = 0
    device.intercept = async (exchange, forward) => {
      if (exchange.method !== 'PUT') return forward()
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
    const spies = (['encrypt', 'decrypt', 'sign', 'deriveKey', 'deriveBits', 'unwrapKey'] as const)
      // The memory of the vault is sealed after the upload, not during it.
      .map((name) => vi.spyOn(crypto.subtle, name))
    let used = 0
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (exchange.url.endsWith('/publish')) {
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
    expect(device.traffic.filter(({ url }) => url.includes(fileId))).toEqual([])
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
      const sent = device.traffic.filter(({ url }) => url.endsWith('/publish'))
      expect(sent).toEqual([])
    }
  })

  it('keeps the only copy when the publishing answer was lost, then notices', async () => {
    const { device } = await newDevice()
    const data = randomBytes(CHUNK)
    const { fileId } = await device.seal(data)
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (exchange.url.endsWith('/publish')) throw new TypeError('network')
      return response
    }
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'offline' })
    expect(device.outbox.list.size).toBe(1)
    heal(device)
    expect(await device.engine.upload(fileId)).toBe(true)
    expect(device.outbox.list.size).toBe(0)
    expect(sha(await device.read(fileId))).toBe(sha(data))
  })

  it('keeps the only copy when the server only claims to have the file', async () => {
    const { device } = await newDevice()
    const { fileId } = await device.seal(randomBytes(CHUNK))
    device.intercept = async (exchange, forward) =>
      exchange.method === 'POST' && exchange.url.endsWith('/uploads')
        ? Response.json({ error: 'conflict' }, { status: 409 })
        : forward()
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'conflict' })
    expect(device.outbox.list.size).toBe(1)
  })

  it('refuses a server that holds other parts under the same names', async () => {
    const { device } = await newDevice()
    const { fileId } = await device.seal(randomBytes(3 * CHUNK))
    device.intercept = async (exchange, forward) =>
      exchange.url.includes('/parts?')
        ? Response.json({ parts: [['1', toBase64Url(randomBytes(32))]], next: null })
        : forward()
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'integrity' })
    expect(device.outbox.list.size).toBe(1)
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
    const { device, phrase } = await newDevice()
    const { fileId } = await device.seal(randomBytes(CHUNK))
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (exchange.url.endsWith('/publish')) throw new TypeError('network')
      return response
    }
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'offline' })
    heal(device)
    const other = new Device(api)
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
    device.intercept = async (exchange, forward) => {
      if (!exchange.url.includes('/uploads')) return forward()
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
    const { device } = await newDevice()
    const left = async () => [
      device.outbox.parts.size,
      (await device.engine.library()).items.length,
      (await api.objects.keys(`${toBase64Url(device.stored?.vaultId as Bytes)}/`)).length,
    ]
    // Never announced: the server is not even asked.
    const first = await device.seal(randomBytes(CHUNK))
    device.traffic.length = 0
    await device.engine.deleteFile(first.fileId)
    expect(device.traffic).toEqual([])
    expect(await left()).toEqual([0, 0, 0])

    // In the middle: the deletion ends the upload by itself.
    const second = await device.seal(randomBytes(8 * CHUNK))
    let deletion: Promise<void> | undefined
    device.intercept = async (exchange, forward) => {
      if (exchange.method === 'PUT') deletion ??= device.engine.deleteFile(second.fileId)
      return forward()
    }
    await expect(device.engine.upload(second.fileId)).rejects.toMatchObject({ code: 'cancelled' })
    await deletion
    heal(device)
    expect(await left()).toEqual([0, 0, 0])

    // Published, but this device never heard of it.
    const third = await device.seal(randomBytes(CHUNK))
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (exchange.url.endsWith('/publish')) throw new TypeError('network')
      return response
    }
    await expect(device.engine.upload(third.fileId)).rejects.toMatchObject({ code: 'offline' })
    heal(device)
    await device.engine.deleteFile(third.fileId)
    expect(await left()).toEqual([0, 0, 0])
  })

  it('shows another device what is unfinished, and lets it give that up', async () => {
    const { device, phrase } = await newDevice()
    const { fileId } = await device.seal(randomBytes(4 * CHUNK), 'b.mov', 'video/quicktime')
    breakAfter(device, 2)
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'offline' })
    heal(device)
    const other = new Device(api)
    await other.recover(phrase, '862540')
    const library = await other.engine.library()
    expect(library.items).toEqual([])
    expect(library.unfinished).toMatchObject([{ fileId, name: 'b.mov', place: 'elsewhere' }])
    await other.engine.cancelImport(fileId)
    expect((await other.engine.library()).unfinished).toEqual([])
    // The device that has the encrypted copy simply starts over.
    expect(await device.engine.upload(fileId)).toBe(true)
    expect((await other.engine.library()).items).toHaveLength(1)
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
  type Records = { records: { id: string; revision: number; seq: number; body: string }[] }
  /** Changes what the server says about the records. */
  const lie = (device: Device, change: (records: Records['records']) => Records['records']) => {
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (!exchange.url.includes('/records?')) return response
      const body = (await response.json()) as Records
      return Response.json({ ...body, records: change(body.records) })
    }
  }
  const honest = (device: Device) => {
    device.intercept = (_, forward) => forward()
  }
  const reload = async (device: Device) => {
    device.lock()
    await device.unlock(PIN)
    return device.engine.library()
  }

  it('notices files that the server leaves out, also after a lock', async () => {
    const { device } = await newDevice()
    await device.import(randomBytes(100), 'a.heic')
    const hidden = await device.import(randomBytes(100), 'b.heic')
    lie(device, (records) => records.filter(({ id }) => id !== hidden.id))
    const { items, missing, returned, damaged } = await reload(device)
    expect(items.map(({ name }) => name)).toEqual(['a.heic'])
    expect(missing).toMatchObject([{ id: hidden.id, name: 'b.heic' }])
    expect([returned.length, damaged]).toEqual([0, 0])
    // Looking again does not make it forget.
    expect((await reload(device)).missing).toHaveLength(1)
    honest(device)
    expect(await reload(device)).toMatchObject({ missing: [], items: [{}, {}] })
  })

  it('does not take the word of the server for a deletion', async () => {
    const { device } = await newDevice()
    const item = await device.import(randomBytes(100), 'a.heic')
    const other = await device.import(randomBytes(100), 'b.heic')
    await device.engine.deleteFile(other.fileId)
    let proof = ''
    lie(device, (records) => {
      proof = records.find(({ id }) => id === other.id)?.body ?? ''
      return records
    })
    expect(await device.engine.library()).toMatchObject({ missing: [], items: [{ id: item.id }] })
    const claims = [proof, toBase64Url(randomBytes(36)), '']
    for (const body of claims) {
      lie(device, (records) =>
        records.map((entry) => (entry.id === item.id ? { ...entry, revision: 2, body } : entry)),
      )
      expect((await device.engine.library()).missing).toMatchObject([{ name: 'a.heic' }])
    }
  })

  it('notices a deleted file that comes back, and does not show it', async () => {
    const { device } = await newDevice()
    const { id, fileId } = await device.import(randomBytes(100), 'secret.heic')
    let old: Records['records'] = []
    lie(device, (records) => {
      old = records
      return records
    })
    await device.engine.library()
    honest(device)
    await device.engine.deleteFile(fileId)
    expect(await device.engine.library()).toMatchObject({ items: [], returned: [], damaged: 0 })
    lie(device, () => old)
    const { items, returned } = await reload(device)
    expect(items).toEqual([])
    expect(returned).toMatchObject([{ id, name: 'secret.heic' }])
    // The owner went back to a backup of the database on purpose.
    await device.engine.acceptChanges()
    expect(await reload(device)).toMatchObject({ items: [{ id }], returned: [], missing: [] })
  })

  it('accepts a loss when the owner says so', async () => {
    const { device } = await newDevice()
    await device.import(randomBytes(100), 'a.heic')
    lie(device, () => [])
    expect((await device.engine.library()).missing).toHaveLength(1)
    await device.engine.acceptChanges()
    expect((await reload(device)).missing).toEqual([])
  })

  it('takes deletions by another device of the owner as they are', async () => {
    const { device, phrase } = await newDevice()
    const { fileId } = await device.import(randomBytes(100))
    const other = new Device(api)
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
      if (exchange.url.includes('/records?') && !changes) {
        changes = device.engine.upload(added.fileId)
        await changes
        await device.engine.deleteFile(doomed.fileId)
      }
      return response
    }
    const { items, missing, returned } = await device.engine.library()
    expect(items.map(({ name }) => name)).toEqual(['new.heic'])
    expect([missing, returned]).toEqual([[], []])
    honest(device)
    expect(await device.engine.library()).toMatchObject({ missing: [], returned: [] })
  })

  it('is never replaced by an empty one because it could not be read', async () => {
    const { device } = await newDevice()
    const hidden = await device.import(randomBytes(100), 'a.heic')
    lie(device, (records) => records.filter(({ id }) => id !== hidden.id))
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
    const { device } = await newDevice()
    const data = randomBytes(4 * CHUNK)
    const { fileId } = await device.import(data)
    const other = await device.import(data, 'other.heic')
    const prefix = await api.objects.folder(fileId)
    const otherPrefix = await api.objects.folder(other.fileId)
    const key = (index: number) => `${prefix}0000${index}`
    const read = (name: string) => api.objects.read(name)
    const originals = await Promise.all([0, 1, 2, 3].map((index) => read(key(index))))
    const restore = () =>
      Promise.all(originals.map((bytes, index) => api.objects.write(key(index), bytes)))
    const flipped = Buffer.from(originals[1] as Buffer)
    flipped[5000] = (flipped[5000] as number) ^ 1

    const attacks: Record<string, () => Promise<unknown>> = {
      corrupted: () => api.objects.write(key(1), flipped),
      truncated: () => api.objects.write(key(1), (originals[1] as Buffer).subarray(0, -1)),
      duplicated: () => api.objects.write(key(1), originals[0] as Buffer),
      reordered: () =>
        Promise.all([
          api.objects.write(key(1), originals[2] as Buffer),
          api.objects.write(key(2), originals[1] as Buffer),
        ]),
      'cross-file': async () =>
        api.objects.write(key(1), await read(key(1).replace(prefix, otherPrefix))),
      'manifest swapped': async () =>
        api.objects.write(`${prefix}manifest`, await read(`${otherPrefix}manifest`)),
    }
    const manifest = await read(`${prefix}manifest`)
    for (const [name, attack] of Object.entries(attacks)) {
      await attack()
      device.lock()
      await device.unlock(PIN)
      await device.engine.library()
      await expect(device.engine.readFile(fileId), name).rejects.toMatchObject({
        code: 'integrity',
      })
      await restore()
      await api.objects.write(`${prefix}manifest`, manifest)
    }
    await api.objects.remove(key(3))
    device.lock()
    await device.unlock(PIN)
    await device.engine.library()
    await expect(device.engine.readFile(fileId)).rejects.toMatchObject({ code: 'not_found' })
    await restore()
    expect(sha(await device.read(fileId))).toBe(sha(data))
  })

  it('reports records that were moved or altered', async () => {
    const { device } = await newDevice()
    await device.import(randomBytes(100), 'a.heic')
    await device.import(randomBytes(100), 'b.heic')
    const vaultId = toBase64Url(device.stored?.vaultId as Uint8Array)
    const { results } = await api.db
      .prepare('SELECT id, body FROM records WHERE vault_id = ?')
      .bind(vaultId)
      .all<{ id: string; body: string }>()
    const [first, second] = results as [{ id: string; body: string }, { id: string; body: string }]
    await api.db
      .prepare('UPDATE records SET body = ? WHERE id = ?')
      .bind(second.body, first.id)
      .run()
    const library = await device.engine.library()
    expect([library.items.length, library.damaged]).toEqual([1, 0])
    expect(library.missing).toMatchObject([{ id: first.id }])
    // Without a memory of the item there is no name for it, but still a warning.
    device.memory = undefined
    device.lock()
    await device.unlock(PIN)
    const again = await device.engine.library()
    expect([again.items.length, again.missing.length, again.damaged]).toEqual([1, 0, 1])
  })

  it('does not take an unfinished file for a published one', async () => {
    const { device } = await newDevice()
    const { fileId } = await device.seal(randomBytes(9 * CHUNK), 'a.mov')
    device.intercept = async (exchange, forward) => {
      if (exchange.method === 'PUT') throw new TypeError('Load failed')
      return forward()
    }
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'offline' })
    await device.outbox.remove(fileId)
    device.lock()
    device.intercept = (_, forward) => forward()
    await device.unlock(PIN)
    // The server lists the sealed record of the upload among the finished ones.
    device.intercept = async ({ url }, forward) => {
      const response = await forward()
      if (!url.includes('/records?')) return response
      const { results } = await api.db
        .prepare('SELECT record_id, pending_record AS record FROM files WHERE vault_id = ?')
        .bind(toBase64Url(device.stored?.vaultId as Bytes))
        .all<{ record_id: string; record: string }>()
      const records = results.map(({ record_id: id, record: body }) => ({ id, revision: 0, body }))
      expect(records).toHaveLength(1)
      return Response.json({ ...((await response.json()) as object), records })
    }
    const { items, damaged } = await device.engine.library()
    expect([items.length, damaged]).toEqual([0, 1])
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
    await api.db
      .prepare('UPDATE enrollments SET share = ? WHERE id = ?')
      .bind(toBase64Url(randomBytes(32)), toBase64Url(stored.enrollmentId))
      .run()
    device.lock()
    await expect(device.unlock(PIN)).rejects.toMatchObject({ code: 'unwrap_failed' })
  })

  it('leaves nothing to test PINs with to someone who lacks only the passkey', async () => {
    const { device } = await newDevice()
    const stored = device.stored as NonNullable<typeof device.stored>
    const { deviceKey, enrollmentId, salt, credentialId, prfSalt } = stored
    const row = await api.db
      .prepare('SELECT pin_verifier FROM enrollments WHERE id = ?')
      .bind(toBase64Url(enrollmentId))
      .first<{ pin_verifier: string }>()
    // The right PIN, the salt, the device key and the server's row.
    const pinKey = cheapPinKey(digits(PIN), salt)
    const matches = async (prf: Bytes) => {
      const { proof } = await bindPin({ pinKey, deviceKey, enrollmentId, salt, prf })
      return createHash('sha256').update(proof).digest('base64url') === row?.pin_verifier
    }
    expect(await matches(new Uint8Array(0))).toBe(false)
    expect(await matches(new Uint8Array(32))).toBe(false)
    const { prf } = await device.sign(credentialId, prfSalt, new Uint8Array(32))
    expect(await matches(prf)).toBe(true)
  })

  it('forgets an abandoned recovery before it takes a PIN', async () => {
    const { device, phrase } = await newDevice()
    await device.import(randomBytes(100))
    device.lock()
    await device.engine.beginRecover(phrase)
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
  it('restores every byte, with a new PIN and passkey, and can evict the lost device', async () => {
    const { device: lost, phrase } = await newDevice()
    const data = randomBytes(3 * CHUNK + 5)
    const { fileId } = await lost.import(data)
    expect(phrase.split(' ')).toHaveLength(24)

    const replacement = new Device(api)
    await replacement.recover(`  ${phrase.toUpperCase().replaceAll(' ', '\n')} `, '862540', true)
    expect((await replacement.engine.library()).items).toHaveLength(1)
    expect(sha(await replacement.read(fileId))).toBe(sha(data))
    replacement.lock()
    await replacement.unlock('862540')

    lost.lock()
    await expect(lost.unlock(PIN)).rejects.toMatchObject({ code: 'unknown_enrollment' })
  })

  it('keeps the working enrollment when the server refuses the new one', async () => {
    const { device, phrase } = await newDevice()
    const before = device.stored
    device.lock()
    device.intercept = async ({ url }, forward) =>
      url.endsWith('enroll/finish')
        ? Response.json({ error: 'ceremony_expired' }, { status: 410 })
        : forward()
    await expect(device.recover(phrase, '862540')).rejects.toMatchObject({
      code: 'ceremony_expired',
    })
    expect(device.stored).toEqual(before)
    device.intercept = (_, forward) => forward()
    device.lock()
    await device.unlock(PIN)
  })

  it('refuses a mistyped or foreign phrase', async () => {
    const { phrase } = await newDevice()
    const device = new Device(api)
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
  const { device, phrase } = await newDevice()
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

  const secrets = [name, 'Passport', marker, THUMBNAIL.toString(), PIN, 'image/heic', String(WIDTH)]
  secrets.push(...phrase.split(' ').map((word) => ` ${word} `))
  const encoded = secrets.flatMap((text) => [text, Buffer.from(text).toString('base64url')])
  const stored: Buffer[] = []
  for (const key of await api.objects.keys()) {
    stored.push(Buffer.from(key), await api.objects.read(key))
  }
  for (const table of [
    'vaults',
    'enrollments',
    'records',
    'files',
    'parts',
    'sessions',
    'ceremonies',
  ]) {
    const { results } = await api.db.prepare(`SELECT * FROM ${table}`).all()
    stored.push(Buffer.from(JSON.stringify(results)))
  }
  stored.push(Buffer.from(JSON.stringify([...device.outbox.list.values()])))
  for (const part of device.outbox.parts.values()) stored.push(Buffer.from(part))
  stored.push(Buffer.from(device.memory as Bytes))
  const sent = device.traffic.map(({ url, headers, body }) =>
    Buffer.concat([Buffer.from(url + headers), body]),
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
