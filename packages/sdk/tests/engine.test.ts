import { createHash, randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { type Api, startApi } from '../../../apps/api/tests/harness'
import { type Bytes, toBase64Url } from '../src/bytes'
import { cleanName, type ImportProgress } from '../src/engine'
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
    const { items, pending, damaged } = await device.engine.library()
    expect([items.length, pending.length, damaged]).toEqual([5, 0, 0])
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

describe('interrupted imports', () => {
  it('notice that the file was published after all, and never delete it', async () => {
    const { device } = await newDevice()
    const data = randomBytes(CHUNK)
    let fileId = ''
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (!exchange.url.endsWith('/publish')) return response
      fileId = exchange.url.split('/').at(-2) as string
      throw new TypeError('network')
    }
    await expect(device.import(data)).rejects.toMatchObject({ code: 'offline' })
    device.intercept = (_, forward) => forward()
    const details = { width: 0, height: 0, durationMs: 0 }
    expect(await device.engine.transfer(fileId, details)).toMatchObject({ fileId })
    await device.engine.cancelImport(fileId)
    await device.engine.library()
    expect(sha(await device.read(fileId))).toBe(sha(data))
  })

  it('do not hide the library when one ends while it loads', async () => {
    const { device } = await newDevice()
    await device.import(randomBytes(100))
    const interrupt = new AbortController()
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (exchange.method === 'PUT') interrupt.abort()
      return response
    }
    const importing = device.import(randomBytes(9 * CHUNK), 'a.mov', undefined, interrupt.signal)
    await expect(importing).rejects.toMatchObject({ code: 'cancelled' })
    device.intercept = (exchange, forward) =>
      exchange.url.includes('/chunks')
        ? Promise.resolve(Response.json({ error: 'not_found' }, { status: 404 }))
        : forward()
    const { items, pending } = await device.engine.library()
    expect([items.length, pending.length]).toEqual([1, 0])
  })

  it('resume after a lock, sending only what is missing', async () => {
    const { device } = await newDevice()
    const data = randomBytes(12 * CHUNK + 99)
    const interrupt = new AbortController()
    let stored = 0
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (exchange.method === 'PUT' && ++stored === 5) interrupt.abort()
      return response
    }
    await expect(
      device.import(data, 'clip.mov', 'video/quicktime', interrupt.signal),
    ).rejects.toMatchObject({ code: 'cancelled' })
    device.intercept = (_, forward) => forward()
    device.lock()
    await device.unlock(PIN)

    const { items, pending } = await device.engine.library()
    expect(items).toEqual([])
    const [upload] = pending
    if (!upload) throw new Error('the interrupted import is not listed')
    expect(upload).toMatchObject({ name: 'clip.mov', sourceAvailable: false, chunkCount: 13 })
    expect(upload.confirmedChunks).toBeGreaterThanOrEqual(5)
    expect(upload.confirmedChunks).toBeLessThan(13)

    device.events.length = 0
    device.engine.attachSource(upload.fileId, new Blob([data]))
    await device.engine.transfer(upload.fileId, upload)
    const last = progressOf(device).at(-1)
    expect(last).toMatchObject({
      skippedChunks: upload.confirmedChunks,
      uploadedChunks: 13 - upload.confirmedChunks,
      doneBytes: data.length,
    })
    expect(sha(await device.read(upload.fileId))).toBe(sha(data))
    expect((await device.engine.library()).pending).toEqual([])
  })

  it('refuse a different file with the same size', async () => {
    const { device } = await newDevice()
    const data = randomBytes(6 * CHUNK)
    const interrupt = new AbortController()
    let stored = 0
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (exchange.method === 'PUT' && ++stored === 3) interrupt.abort()
      return response
    }
    await device.import(data, 'a.mov', 'video/quicktime', interrupt.signal).catch(() => {})
    device.intercept = (_, forward) => forward()
    const [upload] = (await device.engine.library()).pending
    if (!upload) throw new Error('nothing pending')
    const { fileId } = upload
    expect(() => device.engine.attachSource(fileId, new Blob([data.subarray(1)]))).toThrow(
      'source_changed',
    )
    const altered = Buffer.from(data)
    altered[10] = (altered[10] as number) ^ 1
    device.engine.attachSource(fileId, new Blob([altered]))
    await expect(device.engine.transfer(fileId, upload)).rejects.toMatchObject({
      code: 'source_changed',
    })
    device.engine.attachSource(fileId, new Blob([data]))
    await device.engine.transfer(fileId, upload)
    expect(sha(await device.read(fileId))).toBe(sha(data))
  })

  it('survive a connection that drops requests and responses', async () => {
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
    device.intercept = (_, forward) => forward()
    expect(sha(await device.read(fileId))).toBe(sha(data))
  })
})

describe('hostile storage', () => {
  it('rejects corrupted, missing, duplicated, reordered and cross-file chunks', async () => {
    const { device } = await newDevice()
    const data = randomBytes(4 * CHUNK)
    const { fileId } = await device.import(data)
    const other = await device.import(data, 'other.heic')
    const prefix = `${toBase64Url(device.stored?.vaultId as Uint8Array)}/${fileId}/`
    const key = (index: number) => `${prefix}0000${index}`
    const read = async (name: string) =>
      Buffer.from(
        await (
          (await api.bucket.get(name)) as { arrayBuffer(): Promise<ArrayBuffer> }
        ).arrayBuffer(),
      )
    const originals = await Promise.all([0, 1, 2, 3].map((index) => read(key(index))))
    const restore = () =>
      Promise.all(originals.map((bytes, index) => api.bucket.put(key(index), bytes)))
    const flipped = Buffer.from(originals[1] as Buffer)
    flipped[5000] = (flipped[5000] as number) ^ 1

    const attacks: Record<string, () => Promise<unknown>> = {
      corrupted: () => api.bucket.put(key(1), flipped),
      truncated: () => api.bucket.put(key(1), (originals[1] as Buffer).subarray(0, -1)),
      duplicated: () => api.bucket.put(key(1), originals[0] as Buffer),
      reordered: () =>
        Promise.all([
          api.bucket.put(key(1), originals[2] as Buffer),
          api.bucket.put(key(2), originals[1] as Buffer),
        ]),
      'cross-file': async () =>
        api.bucket.put(key(1), await read(key(1).replace(fileId, other.fileId))),
      'manifest swapped': async () =>
        api.bucket.put(
          `${prefix}manifest`,
          await read(`${prefix.replace(fileId, other.fileId)}manifest`),
        ),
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
      await api.bucket.put(`${prefix}manifest`, manifest)
    }
    await api.bucket.delete(key(3))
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
    expect([library.items.length, library.damaged]).toEqual([1, 1])
  })

  it('does not take an unfinished file for a published one', async () => {
    const { device } = await newDevice()
    const interrupt = new AbortController()
    device.intercept = async (exchange, forward) => {
      const response = await forward()
      if (exchange.method === 'PUT') interrupt.abort()
      return response
    }
    const importing = device.import(randomBytes(9 * CHUNK), 'a.mov', undefined, interrupt.signal)
    await expect(importing).rejects.toMatchObject({ code: 'cancelled' })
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
  await device.import(data, name)
  device.lock()
  await device.unlock(PIN)
  await device.engine.library()

  const secrets = [name, 'Passport', marker, THUMBNAIL.toString(), PIN, 'image/heic', String(WIDTH)]
  secrets.push(...phrase.split(' ').map((word) => ` ${word} `))
  const encoded = secrets.flatMap((text) => [text, Buffer.from(text).toString('base64url')])
  const objects = await api.bucket.list()
  const stored: Buffer[] = []
  for (const { key, customMetadata } of objects.objects) {
    const object = (await api.bucket.get(key)) as { arrayBuffer(): Promise<ArrayBuffer> }
    stored.push(Buffer.from(key + JSON.stringify(customMetadata)))
    stored.push(Buffer.from(await object.arrayBuffer()))
  }
  for (const table of ['vaults', 'enrollments', 'records', 'files', 'sessions', 'ceremonies']) {
    const { results } = await api.db.prepare(`SELECT * FROM ${table}`).all()
    stored.push(Buffer.from(JSON.stringify(results)))
  }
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
