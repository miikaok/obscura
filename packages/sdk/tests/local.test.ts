// A vault that is kept on the device only, and the backups that make up for it.
import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { FakeS3 } from '../../../tests/support/s3'
import { type Bytes, toBase64Url } from '../src/bytes'
import { CHUNK, Device, fetchStream } from './device'

const PIN = '493817'
const options = [undefined, () => {}] as const

async function newPhone() {
  const storage = new FakeS3({ page: 3 })
  const device = new Device(storage)
  device.local = true
  return { device, storage, phrase: await device.create(PIN) }
}

const names = async (device: Device) =>
  (await device.engine.library()).items.map(({ name }) => name).sort()

async function backUp(device: Device, everything = true): Promise<Blob[]> {
  const { files, damaged } = await device.engine.planBackup(everything, ...options)
  expect(damaged).toEqual([])
  return Promise.all(files.map(({ name }) => device.engine.readBackupFile(name)))
}

/** Offsets of the objects in a tar file, by name. */
async function objectsIn(file: Blob): Promise<Map<string, { at: number; size: number }>> {
  const bytes = Buffer.from(await file.arrayBuffer())
  const found = new Map<string, { at: number; size: number }>()
  for (let at = 0; bytes[at]; ) {
    const name = bytes.toString('latin1', at, at + 100).replace(/\0.*$/s, '')
    const size = Number.parseInt(bytes.toString('latin1', at + 124, at + 135), 8)
    found.set(name, { at: at + 512, size })
    at += 512 + Math.ceil(size / 512) * 512
  }
  return found
}

async function damage(file: Blob, matches: RegExp): Promise<Blob> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const [, object] = [...(await objectsIn(file))].find(([name]) => matches.test(name)) ?? []
  if (!object) throw new Error('no such object')
  const at = object.at + object.size - 1
  bytes[at] = (bytes[at] ?? 0) ^ 1
  return new Blob([bytes])
}

/** The same file without one of its objects. */
async function without(file: Blob, matches: RegExp): Promise<Blob> {
  const [, object] = [...(await objectsIn(file))].find(([name]) => matches.test(name)) ?? []
  if (!object) throw new Error('no such object')
  const end = object.at + Math.ceil(object.size / 512) * 512
  return new Blob([file.slice(0, object.at - 512), file.slice(end)])
}

describe('a vault on the device only', () => {
  it('never sends a request, whatever is done with it', async () => {
    const { device } = await newPhone()
    const data = randomBytes(3 * CHUNK + 5)
    const { fileId, onlyHere } = await device.seal(data)
    expect(onlyHere).toBe(false)
    device.lock()
    expect(await device.unlock(PIN)).toEqual({ failuresBefore: 0, local: true })
    const { items, missing, unfinished, damaged } = await device.engine.library()
    expect(items).toMatchObject([{ fileId, onlyHere: false }])
    expect([missing, unfinished, damaged]).toEqual([[], [], 0])
    expect(await device.read(fileId)).toEqual(data)
    await device.engine.thumbnail(fileId)
    expect((await device.engine.vaultStatus()).usedBytes).toBeGreaterThan(data.length)
    await device.engine.checkBackup(await backUp(device), ...options)
    await device.engine.deleteFile(fileId)
    expect((await device.engine.library()).items).toEqual([])
    expect((await device.engine.vaultStatus()).usedBytes).toBe(0)
    expect([device.outbox.list.size, device.outbox.parts.size]).toEqual([0, 0])
    expect(device.traffic).toEqual([])
  })

  it('opens again with the recovery phrase, also after ten wrong PINs', async () => {
    const { device, phrase } = await newPhone()
    const data = randomBytes(CHUNK)
    const { fileId } = await device.seal(data)
    device.lock()
    device.attempts = { failures: 9, lastMs: 0 } as never
    await expect(device.unlock('000001')).rejects.toMatchObject({ code: 'enrollment_destroyed' })
    expect(await device.engine.status()).toMatchObject({ enrolled: false, onDevice: true })
    await device.recover(phrase, '862540')
    expect(await device.engine.library()).toMatchObject({ items: [{ fileId }], missing: [] })
    expect(await device.read(fileId)).toEqual(data)
    device.lock()
    await device.unlock('862540')
  })

  it('is not replaced by a new vault until it is erased', async () => {
    const { device } = await newPhone()
    await device.seal(randomBytes(10))
    device.lock()
    device.stored = undefined
    await expect(device.create(PIN)).rejects.toMatchObject({ code: 'device_in_use' })
    device.local = false
    await expect(device.create(PIN)).rejects.toMatchObject({ code: 'device_in_use' })
    expect(device.outbox.list.size).toBe(1)
    await device.engine.eraseLocalVault()
    expect(await device.engine.status()).toEqual({ enrolled: false, onDevice: false, waiting: 0 })
    expect([device.outbox.parts.size, device.outbox.list.size, device.memory]).toEqual([
      0,
      0,
      undefined,
    ])
    await device.create(PIN)
  })

  it('notices items that the browser has lost', async () => {
    const { device } = await newPhone()
    const { id, fileId } = await device.seal(randomBytes(10), 'gone.jpg')
    await device.seal(randomBytes(10), 'kept.jpg')
    device.outbox.list.delete(fileId)
    device.lock()
    await device.unlock(PIN)
    const { items, missing } = await device.engine.library()
    expect(items).toHaveLength(1)
    expect(missing).toMatchObject([{ id, name: 'gone.jpg' }])
    await device.engine.acceptChanges()
    expect((await device.engine.library()).missing).toEqual([])
  })

  it('says that a damaged part is damaged', async () => {
    const { device } = await newPhone()
    const { fileId } = await device.seal(randomBytes(10))
    device.outbox.parts.delete(`${fileId}/0`)
    await expect(device.engine.readFile(fileId)).rejects.toMatchObject({
      code: 'local_copy_damaged',
    })
  })
})

describe('connecting a storage later', () => {
  it('uploads what is there, without any original', async () => {
    const { device, storage, phrase } = await newPhone()
    const files = [randomBytes(2 * CHUNK), randomBytes(77)]
    const items = [await device.seal(files[0] as Buffer), await device.seal(files[1] as Buffer)]
    await device.engine.connectStorage(device.settings)
    expect(await device.engine.status()).toEqual({ enrolled: true, onDevice: false, waiting: 2 })
    const before = await device.engine.library()
    expect(before.items.map(({ onlyHere }) => onlyHere)).toEqual([true, true])
    expect([before.missing, before.returned, before.damaged]).toEqual([[], [], 0])
    for (const { fileId } of items) expect(await device.engine.upload(fileId)).toBe(true)
    expect(device.outbox.list.size).toBe(0)
    device.lock()
    expect(await device.unlock(PIN)).toEqual({ failuresBefore: 0, local: false })

    const other = new Device(storage)
    await other.recover(phrase, PIN)
    await other.engine.library()
    for (const [at, { fileId }] of items.entries()) {
      expect(await other.read(fileId)).toEqual(files[at])
    }
  })

  it('changes nothing when the storage refuses, or holds another vault', async () => {
    const { device, storage } = await newPhone()
    const { fileId } = await device.seal(randomBytes(10))
    const wrong = { ...device.settings, secretAccessKey: 'wrong' }
    await expect(device.engine.connectStorage(wrong)).rejects.toMatchObject({
      code: 'storage_rejected',
    })
    await new Device(storage).create(PIN)
    await expect(device.engine.connectStorage(device.settings)).rejects.toMatchObject({
      code: 'vault_exists',
    })
    device.lock()
    expect(await device.unlock(PIN)).toMatchObject({ local: true })
    expect((await device.engine.library()).items).toMatchObject([{ fileId }])
  })

  it('can be repeated when the answer of the storage got lost', async () => {
    const { device } = await newPhone()
    const { fileId } = await device.seal(randomBytes(10))
    device.intercept = async ({ method, path }, forward) => {
      const response = await forward()
      if (method === 'PUT' && path === 'vault') throw new TypeError('network')
      return response
    }
    await expect(device.engine.connectStorage(device.settings)).rejects.toMatchObject({
      code: 'storage_unreachable',
    })
    device.intercept = (_, forward) => forward()
    device.lock()
    expect(await device.unlock(PIN)).toMatchObject({ local: true })
    await device.engine.connectStorage(device.settings)
    expect((await device.engine.library()).items).toMatchObject([{ fileId, onlyHere: true }])
    expect(await device.engine.upload(fileId)).toBe(true)
  })
})

describe('backups', () => {
  it('open on a new phone with the recovery phrase alone', async () => {
    const { device, phrase } = await newPhone()
    const files = new Map([
      ['a.jpg', randomBytes(3 * CHUNK + 1)],
      ['b.jpg', randomBytes(1)],
    ])
    for (const [name, data] of files) await device.seal(data, name)
    const backup = await backUp(device)

    const phone = new Device(new FakeS3())
    phone.local = true
    await phone.recover(phrase, '862540', { from: 'backup', files: backup })
    expect(await phone.engine.library()).toMatchObject({ items: [], missing: [] })
    expect(await phone.engine.restoreBackup(backup, false, ...options)).toEqual({
      restored: 2,
      repaired: 0,
      present: 0,
      deleted: 0,
      damaged: 0,
      cutOff: false,
      filesMissing: false,
      lacking: 0,
    })
    phone.lock()
    await phone.unlock('862540')
    const { items } = await phone.engine.library()
    expect(items).toHaveLength(2)
    for (const { fileId, name } of items) expect(await phone.read(fileId)).toEqual(files.get(name))
    expect(phone.traffic).toEqual([])
    // It came from a backup, so it is in one.
    expect((await phone.engine.vaultStatus()).backup).toMatchObject({ left: 0 })
  })

  it('hold exactly what a bucket would, and no more', async () => {
    const { device } = await newPhone()
    await device.seal(randomBytes(3 * CHUNK))
    const [file] = await backUp(device)
    const bytes = Buffer.from(await (file as Blob).arrayBuffer())
    const inFile = await objectsIn(file as Blob)
    // Apart from an empty object that says which part of which backup this is.
    const label = [...inFile.keys()].find((name) => name.includes('/backup/')) as string
    expect(label).toMatch(/^[\w-]{22}\/backup\/[\w-]{22}\/1\/1-of-1$/)
    expect(inFile.get(label)?.size).toBe(0)
    inFile.delete(label)
    const { fileId } = (await device.engine.library()).items[0] as { fileId: string }
    const vault = toBase64Url(device.stored?.vaultId as Bytes)
    await device.engine.connectStorage(device.settings)
    await device.engine.library()
    await device.engine.upload(fileId)
    const { objects } = device.storage
    expect([...inFile.keys()].sort()).toEqual([...objects.keys()].sort())
    for (const [name, { at, size }] of inFile) {
      expect(name === 'vault' || name.startsWith(`${vault}/`)).toBe(true)
      expect(bytes.subarray(at, at + size)).toEqual(objects.get(name))
    }
    expect(bytes.includes('IMG_0001')).toBe(false)
    expect(bytes.length % 512).toBe(0)
  })

  it('count only once the saved file was checked', async () => {
    const { device } = await newPhone()
    await device.seal(randomBytes(100), 'first.jpg')
    const left = async () => (await device.engine.vaultStatus()).backup?.left
    const [first] = (await backUp(device)) as [Blob]
    expect(await left()).toBe(1)
    for (const object of [/\/00000$/, /\/manifest$/, /\.1$/]) {
      for (const spoilt of [await damage(first, object), await without(first, object)]) {
        const result = await device.engine.checkBackup([spoilt], ...options)
        expect(result, String(object)).toMatchObject({ confirmed: 0, damaged: 1, left: 1 })
      }
    }
    expect(await device.engine.checkBackup([first], ...options)).toEqual({
      confirmed: 1,
      damaged: 0,
      missing: 0,
      gone: 0,
      left: 0,
      cutOff: false,
    })
    expect(await left()).toBe(0)

    // The next one holds only what is new.
    await device.seal(randomBytes(100), 'second.jpg')
    expect(await left()).toBe(1)
    const [second] = (await backUp(device, false)) as [Blob]
    expect(
      [...(await objectsIn(second)).keys()].filter((name) => name.endsWith('.1')),
    ).toHaveLength(1)
    expect(await device.engine.checkBackup([second], ...options)).toMatchObject({
      confirmed: 1,
      missing: 1,
      left: 0,
    })
    device.lock()
    await device.unlock(PIN)
    expect(await left()).toBe(0)
    expect(await device.engine.planBackup(false, ...options)).toEqual({ files: [], damaged: [] })
  })

  it('leave out what is damaged here, and say so', async () => {
    const { device } = await newPhone()
    const { fileId } = await device.seal(randomBytes(2 * CHUNK), 'broken.jpg')
    await device.seal(randomBytes(10), 'fine.jpg')
    device.outbox.parts.get(`${fileId}/1`)?.fill(0, 50, 60)
    const plan = await device.engine.planBackup(true, ...options)
    expect(plan).toMatchObject({ files: [{ items: 1 }], damaged: ['broken.jpg'] })
  })

  it('survive an entry that the database cannot read', async () => {
    const { device } = await newPhone()
    const { fileId } = await device.seal(randomBytes(10), 'broken.jpg')
    await device.seal(randomBytes(10), 'fine.jpg')
    const { read } = device.outbox
    device.outbox.read = async (id, name) => {
      if (id === fileId) throw new DOMException('unreadable', 'UnknownError')
      return read(id, name)
    }
    const plan = await device.engine.planBackup(true, ...options)
    expect(plan).toMatchObject({ files: [{ items: 1 }], damaged: ['broken.jpg'] })
  })

  it('restore only flawless items, and leave nothing of the others', async () => {
    for (const part of [/\/00001$/, /\/manifest$/, /\/thumbnail$/, /\.1$/]) {
      const { device, phrase } = await newPhone()
      await device.seal(randomBytes(3 * CHUNK), 'a.jpg')
      const [file] = (await backUp(device)) as [Blob]
      const phone = new Device(new FakeS3())
      phone.local = true
      const files = [await damage(file, part)]
      await phone.recover(phrase, PIN, { from: 'backup', files })
      const result = await phone.engine.restoreBackup(files, false, ...options)
      expect(result, String(part)).toMatchObject({ restored: 0, damaged: 1 })
      expect([phone.outbox.list.size, phone.outbox.parts.size]).toEqual([0, 0])
      expect(await phone.engine.library()).toMatchObject({ items: [], unfinished: [], damaged: 0 })
      // A good copy of the file still works afterwards.
      const good = await phone.engine.restoreBackup([file], false, ...options)
      expect(good).toMatchObject({ restored: 1, damaged: 0 })
    }
  })

  it('restore the other items when a part of one is missing', async () => {
    const { device } = await newPhone()
    await device.seal(randomBytes(3 * CHUNK), 'a.jpg')
    await device.seal(randomBytes(3 * CHUNK), 'b.jpg')
    const [file] = (await backUp(device)) as [Blob]
    for (const { fileId } of (await device.engine.library()).items) {
      await device.engine.deleteFile(fileId)
    }
    for (const part of [/\/00000$/, /\/00001$/, /\/thumbnail$/, /\/manifest$/, /\.1$/]) {
      const files = [await without(file, part)]
      const result = await device.engine.restoreBackup(files, true, ...options)
      expect(result, String(part)).toMatchObject({ restored: 1, damaged: 1 })
      const [{ fileId }] = (await device.engine.library()).items as [{ fileId: string }]
      await device.engine.deleteFile(fileId)
      expect([device.outbox.list.size, device.outbox.parts.size]).toEqual([0, 0])
    }
  })

  it('give back what a file that was cut off still holds', async () => {
    const { device, phrase } = await newPhone()
    await device.seal(randomBytes(CHUNK), 'a.jpg')
    await device.seal(randomBytes(CHUNK), 'b.jpg')
    const [file] = (await backUp(device)) as [Blob]
    const phone = new Device(new FakeS3())
    phone.local = true
    const files = [file.slice(0, file.size - CHUNK)]
    await phone.recover(phrase, PIN, { from: 'backup', files })
    const result = await phone.engine.restoreBackup(files, false, ...options)
    expect(result).toMatchObject({ restored: 1, cutOff: true })
    expect(await names(phone)).toEqual(['a.jpg'])
  })

  it('do not bring back deleted items unless asked, and then for good', async () => {
    const { device } = await newPhone()
    const data = randomBytes(CHUNK)
    const { fileId } = await device.seal(data, 'a.jpg')
    const files = await backUp(device)
    await device.engine.deleteFile(fileId)
    expect(await device.engine.restoreBackup(files, false, ...options)).toMatchObject({
      restored: 0,
      deleted: 1,
    })
    expect(await names(device)).toEqual([])
    expect(await device.engine.restoreBackup(files, true, ...options)).toMatchObject({
      restored: 1,
    })
    // The file knows it by its old name only, so it has to go into the next one.
    expect((await device.engine.vaultStatus()).backup?.left).toBe(1)
    expect(await device.engine.restoreBackup(files, true, ...options)).toMatchObject({ present: 1 })
    device.lock()
    await device.unlock(PIN)
    expect(await device.engine.library()).toMatchObject({ missing: [], returned: [] })
    expect(await names(device)).toEqual(['a.jpg'])
    expect(await device.read(fileId)).toEqual(data)
    // Also in a storage that is told about both.
    await device.engine.connectStorage(device.settings)
    await device.engine.library()
    expect(await device.engine.upload(fileId)).toBe(true)
    expect(await names(device)).toEqual(['a.jpg'])
  })

  it('can be repeated after a lock in the middle', async () => {
    const { device, phrase } = await newPhone()
    const data = randomBytes(3 * CHUNK)
    const { fileId } = await device.seal(data, 'a.jpg')
    const files = await backUp(device)
    const phone = new Device(new FakeS3())
    phone.local = true
    await phone.recover(phrase, PIN, { from: 'backup', files })
    const { write } = phone.outbox
    let stuck = () => {}
    const reached = new Promise<void>((resolve) => {
      stuck = resolve
    })
    phone.outbox.write = async (id, name, part) => {
      if (name !== 2) return write(id, name, part)
      stuck()
      return new Promise(() => {})
    }
    void phone.engine.restoreBackup(files, false, ...options)
    await reached
    phone.lock()
    phone.outbox.write = write
    await phone.unlock(PIN)
    const half = await phone.engine.library()
    expect(half).toMatchObject({ items: [], unfinished: [{ fileId, place: 'backup' }] })
    expect(await phone.engine.restoreBackup(files, false, ...options)).toMatchObject({
      restored: 1,
    })
    expect(await phone.read(fileId)).toEqual(data)
    expect((await phone.engine.library()).unfinished).toEqual([])
  })

  it('stop when the device is full, without half an item', async () => {
    const { device, phrase } = await newPhone()
    await device.seal(randomBytes(3 * CHUNK), 'a.jpg')
    const files = await backUp(device)
    const phone = new Device(new FakeS3())
    phone.local = true
    await phone.recover(phrase, PIN, { from: 'backup', files })
    phone.outbox.free = CHUNK
    await expect(phone.engine.restoreBackup(files, false, ...options)).rejects.toMatchObject({
      code: 'device_full',
    })
    expect(phone.outbox.list.size).toBe(0)
  })

  it('refuse other files and other vaults', async () => {
    const { device, phrase } = await newPhone()
    await device.seal(randomBytes(10))
    const mine = await backUp(device)
    const other = await newPhone()
    await other.device.seal(randomBytes(10))
    const foreign = await backUp(other.device)
    const restore = (files: Blob[]) => device.engine.restoreBackup(files, false, ...options)
    await expect(restore(foreign)).rejects.toMatchObject({ code: 'backup_foreign' })
    await expect(restore([...mine, ...foreign])).rejects.toMatchObject({ code: 'backup_foreign' })
    const junk = [new Blob([]), new Blob([randomBytes(5_000)]), new Blob([new Uint8Array(4096)])]
    for (const file of junk) {
      await expect(restore([file])).rejects.toMatchObject({ code: 'backup_invalid' })
    }
    // A phone that keeps a vault does not take in another one.
    await expect(
      other.device.engine.beginRecover({ from: 'backup', files: mine }, phrase),
    ).rejects.toMatchObject({ code: 'device_in_use' })
    const wrong = new Device(new FakeS3())
    await expect(
      wrong.engine.beginRecover({ from: 'backup', files: mine }, other.phrase),
    ).rejects.toMatchObject({ code: 'recovery_rejected' })
  })

  it('can be downloaded as a stream of exactly the same bytes', async () => {
    const { device } = await newPhone()
    await device.seal(randomBytes(5 * CHUNK))
    const { files } = await device.engine.planBackup(true, ...options)
    const [{ name, bytes }] = files as [{ name: string; bytes: number }]
    const whole = await device.engine.readBackupFile(name)
    expect(whole.size).toBe(bytes)
    const token = await device.engine.openBackupFile(name)
    const { head, body, last } = await fetchStream(device, token)
    expect(head).toMatchObject({ status: 200, size: bytes, downloadName: name })
    expect(last).toEqual({ type: 'end' })
    expect(body).toEqual(Buffer.from(await whole.arrayBuffer()))
    expect(device.events.filter(({ type }) => type === 'export')).toMatchObject([
      { fileId: name, token, outcome: 'started' },
      { fileId: name, token, outcome: 'done' },
    ])
  })

  it('are not called good because an earlier one was', async () => {
    const { device } = await newPhone()
    await device.seal(randomBytes(CHUNK), 'a.jpg')
    await device.seal(randomBytes(CHUNK), 'b.jpg')
    const [file] = (await backUp(device)) as [Blob]
    const check = (...files: Blob[]) => device.engine.checkBackup(files, ...options)
    expect(await check(file)).toMatchObject({ confirmed: 2, damaged: 0, cutOff: false })
    const stub = file.slice(0, 5_000)
    expect(await check(stub)).toMatchObject({ confirmed: 0, left: 0, cutOff: true })
    const half = file.slice(0, file.size - CHUNK)
    expect(await check(half)).toMatchObject({ confirmed: 1, missing: 1, left: 0, cutOff: true })
    // A bad copy next to a good one does no harm.
    expect(await check(file, stub)).toMatchObject({ confirmed: 2, damaged: 0, cutOff: true })
    expect(await check(stub, file)).toMatchObject({ confirmed: 2, damaged: 0, cutOff: true })
  })

  it('never have the same name twice, and say what they hold', async () => {
    const { device, phrase } = await newPhone()
    await device.seal(randomBytes(CHUNK), 'a.jpg')
    const full = await backUp(device)
    const [{ name }] = (await device.engine.planBackup(true, ...options)).files as [
      { name: string },
    ]
    await device.engine.checkBackup(full, ...options)
    await device.seal(randomBytes(CHUNK), 'b.jpg')
    const [next] = (await device.engine.planBackup(false, ...options)).files
    expect(name).toMatch(/^obscura-backup-\d{4}-\d\d-\d\d-\d{6}\.tar$/)
    expect(next?.name).toMatch(/^obscura-backup-\d{4}-\d\d-\d\d-\d{6}-new-items\.tar$/)
    const fresh = await backUp(device, false)

    const phone = new Device(new FakeS3())
    phone.local = true
    await phone.recover(phrase, PIN, { from: 'backup', files: fresh })
    const restore = (files: Blob[]) => phone.engine.restoreBackup(files, false, ...options)
    expect(await restore(fresh)).toMatchObject({ restored: 1, lacking: 1 })
    expect(await restore([...fresh, ...full])).toMatchObject({ restored: 1, lacking: 0 })
  })

  it('notice that one of several files was not chosen', async () => {
    const { device, phrase } = await newPhone()
    device.volumeBytes = CHUNK
    device.lock()
    await device.unlock(PIN)
    for (const name of ['a.jpg', 'b.jpg', 'c.jpg']) await device.seal(randomBytes(CHUNK), name)
    const files = await backUp(device)
    expect(files).toHaveLength(3)
    const phone = new Device(new FakeS3())
    phone.local = true
    await phone.recover(phrase, PIN, { from: 'backup', files })
    const restore = (some: Blob[]) => phone.engine.restoreBackup(some, false, ...options)
    expect(await restore(files.slice(1))).toMatchObject({ restored: 2, filesMissing: true })
    expect(await restore(files)).toMatchObject({ restored: 1, present: 2, filesMissing: false })
  })

  it('notice an end that a broken copy filled with zeros', async () => {
    const { device, phrase } = await newPhone()
    for (const name of ['a.jpg', 'b.jpg', 'c.jpg']) await device.seal(randomBytes(CHUNK), name)
    const [file] = (await backUp(device)) as [Blob]
    const records = [...(await objectsIn(file))].filter(([name]) => name.endsWith('.1'))
    const [, { at, size }] = records[0] as [string, { at: number; size: number }]
    const end = at + Math.ceil(size / 512) * 512
    const files = [new Blob([file.slice(0, end), new Uint8Array(file.size - end)])]
    const phone = new Device(new FakeS3())
    phone.local = true
    await phone.recover(phrase, PIN, { from: 'backup', files })
    expect(await phone.engine.restoreBackup(files, false, ...options)).toMatchObject({
      restored: 1,
      cutOff: true,
    })
  })

  it('repair what this device has damaged or lost', async () => {
    const { device } = await newPhone()
    const data = randomBytes(3 * CHUNK)
    const { fileId } = await device.seal(data, 'a.jpg')
    const files = await backUp(device)
    const restore = (some = files) => device.engine.restoreBackup(some, false, ...options)
    expect(await restore()).toMatchObject({ present: 1, repaired: 0 })
    for (const part of ['1', 'manifest', 'thumbnail']) {
      device.outbox.parts.get(`${fileId}/${part}`)?.fill(0, 50, 60)
      device.outbox.parts.delete(`${fileId}/0`)
      const bad = [
        await damage(files[0] as Blob, new RegExp(`/${part.padStart(5, '0')}$|/${part}$`)),
      ]
      expect(await restore(bad), part).toMatchObject({ damaged: 1, repaired: 0 })
      expect(await restore(), part).toMatchObject({ repaired: 1, present: 0, damaged: 0 })
      expect(await device.read(fileId)).toEqual(data)
      await device.engine.thumbnail(fileId)
    }
    // The browser loses the whole item while the vault is open.
    device.outbox.list.delete(fileId)
    expect((await device.engine.library()).missing).toMatchObject([{ name: 'a.jpg' }])
    expect(await restore()).toMatchObject({ restored: 1, present: 0 })
    expect(await device.read(fileId)).toEqual(data)
  })

  it('are of use as long as one copy of an item is good', async () => {
    const { device, phrase } = await newPhone()
    await device.seal(randomBytes(CHUNK), 'a.jpg')
    const [good] = (await backUp(device)) as [Blob]
    const bad = await damage(good, /\/00000$/)
    for (const files of [
      [good, bad],
      [bad, good],
    ]) {
      const phone = new Device(new FakeS3())
      phone.local = true
      await phone.recover(phrase, PIN, { from: 'backup', files })
      const result = await phone.engine.restoreBackup(files, false, ...options)
      expect(result).toMatchObject({ restored: 1, present: 0, damaged: 0 })
    }
  })

  it('can be restored next to a storage, without a second copy', async () => {
    const { device } = await newPhone()
    const { fileId } = await device.seal(randomBytes(CHUNK), 'a.jpg')
    const files = await backUp(device)
    await device.engine.connectStorage(device.settings)
    await device.engine.library()
    await device.engine.upload(fileId)
    const result = await device.engine.restoreBackup(files, false, ...options)
    expect(result).toMatchObject({ present: 1, restored: 0 })
    expect(device.outbox.list.size).toBe(0)
  })

  it('survive a storage that has a proof of the deletion', async () => {
    const { device, phrase } = await newPhone()
    const data = randomBytes(CHUNK)
    const { fileId } = await device.seal(data, 'a.jpg')
    const files = await backUp(device)
    await device.engine.connectStorage(device.settings)
    await device.engine.library()
    await device.engine.upload(fileId)
    await device.engine.deleteFile(fileId)
    // This device knows about it, also now that the vault has a storage.
    expect(await device.engine.restoreBackup(files, false, ...options)).toMatchObject({
      deleted: 1,
    })

    const phone = new Device(device.storage)
    phone.local = true
    await phone.recover(phrase, PIN, { from: 'backup', files })
    expect(await phone.engine.restoreBackup(files, false, ...options)).toMatchObject({
      restored: 1,
    })
    await phone.engine.connectStorage(phone.settings)
    expect(await names(phone)).toEqual(['a.jpg'])
    expect(await phone.engine.upload(fileId)).toBe(true)
    phone.lock()
    await phone.unlock(PIN)
    expect(await names(phone)).toEqual(['a.jpg'])
    expect(await phone.read(fileId)).toEqual(data)
  })
})

describe('two windows', () => {
  it('cannot both create a vault', async () => {
    const device = new Device(new FakeS3())
    device.local = true
    const late = await device.engine.beginCreate(null)
    const second = device.engine
    device.lock()
    const phrase = await device.create(PIN)
    const { fileId } = await device.seal(randomBytes(CHUNK))
    device.engine = second
    await expect(device.enroll(late, '862540')).rejects.toMatchObject({ code: 'device_in_use' })
    device.lock()
    await device.unlock(PIN)
    expect((await device.engine.library()).items).toMatchObject([{ fileId }])
    device.lock()
    await device.recover(phrase, '862540')
    expect((await device.engine.library()).items).toMatchObject([{ fileId }])
  })

  it('agree about a storage that one of them has added', async () => {
    const { device } = await newPhone()
    const data = randomBytes(2 * CHUNK)
    const { fileId, id } = await device.seal(data)
    const old = []
    for (let at = 0; at < 4; at++) old.push(await device.secondWindow(PIN))
    for (const window of old) await window.library()
    const { engine } = device
    await engine.connectStorage(device.settings)
    await engine.library()
    expect(await engine.upload(fileId)).toBe(true)

    const [viewer, list, backup, deleter] = old as [
      typeof engine,
      typeof engine,
      typeof engine,
      typeof engine,
    ]
    const { digest } = await viewer.readFile(fileId)
    expect(digest).toBeTruthy()
    expect(await list.library()).toMatchObject({ local: false, items: [{ fileId }], missing: [] })
    await expect(backup.planBackup(true, ...options)).rejects.toMatchObject({ code: 'conflict' })
    await deleter.deleteFile(fileId)
    expect([...device.storage.objects.keys()].some((name) => name.endsWith(`${id}.2`))).toBe(true)
    device.lock()
    await device.unlock(PIN)
    expect(await device.engine.library()).toMatchObject({ items: [], returned: [], missing: [] })
  })

  it('delete an item while the other one publishes it', async () => {
    const { device } = await newPhone()
    const { fileId } = await device.seal(randomBytes(CHUNK))
    const first = await device.secondWindow(PIN)
    await first.library()
    await device.engine.connectStorage(device.settings)
    await device.engine.library()
    let deleting: Promise<void> | undefined
    device.intercept = async ({ method, path }, forward) => {
      if (method === 'PUT' && path.endsWith('.1') && !deleting) {
        deleting = first.deleteFile(fileId)
        await deleting
      }
      return forward()
    }
    expect(await device.engine.upload(fileId)).toBe(false)
    device.lock()
    await device.unlock(PIN)
    expect(await device.engine.library()).toMatchObject({ items: [], returned: [], missing: [] })
  })

  it('do not undo each other when both restore the same backup', async () => {
    const { device, phrase } = await newPhone()
    const { fileId } = await device.seal(randomBytes(3 * CHUNK))
    const files = await backUp(device)
    const phone = new Device(new FakeS3())
    phone.local = true
    await phone.recover(phrase, PIN, { from: 'backup', files })
    const first = await phone.secondWindow(PIN)
    const second = phone.engine
    const both = [first, second].map((window) => window.restoreBackup(files, false, ...options))
    const results = await Promise.all(both)
    expect(results.map(({ restored, present }) => [restored, present]).sort()).toEqual([
      [0, 1],
      [1, 0],
    ])
    // Closed in the middle, the other window must not take the item with it.
    await first.deleteFile(fileId)
    const abort = new AbortController()
    const { freeBytes } = phone.outbox
    let others: Promise<unknown> | undefined
    phone.outbox.freeBytes = async () => {
      others ??= first.restoreBackup(files, true, ...options)
      abort.abort()
      return freeBytes()
    }
    await expect(second.restoreBackup(files, true, abort.signal, () => {})).rejects.toBeTruthy()
    expect(await others).toMatchObject({ restored: 1 })
    expect((await first.library()).items).toMatchObject([{ fileId }])
    expect(phone.outbox.list.size).toBe(1)
  })

  it('do not take the deletion in the other one for a loss', async () => {
    const { device } = await newPhone()
    const { fileId } = await device.seal(randomBytes(CHUNK))
    const first = await device.secondWindow(PIN)
    await first.library()
    await device.engine.library()
    await device.engine.deleteFile(fileId)
    expect(await first.library()).toMatchObject({ items: [], missing: [] })
    // Nor an import that ends between two looks.
    const { entries } = device.outbox
    let sealing: Promise<unknown> | undefined
    device.outbox.entries = async () => {
      const before = await entries()
      sealing ??= device.seal(randomBytes(CHUNK))
      await sealing
      return before
    }
    expect((await first.library()).missing).toEqual([])
  })
})

describe('a vault on the device only, at a bad moment', () => {
  it('finishes a deletion that a lock cut short', async () => {
    const { device } = await newPhone()
    const { fileId } = await device.seal(randomBytes(CHUNK))
    const files = await backUp(device)
    const { remove } = device.outbox
    for (const when of ['before', 'after']) {
      if (when === 'after') await device.engine.restoreBackup(files, true, ...options)
      const reached = new Promise<void>((resolve) => {
        device.outbox.remove = async (...input) => {
          if (when === 'after') await remove(...input)
          resolve()
          return new Promise(() => {})
        }
      })
      void device.engine.deleteFile(fileId)
      await reached
      device.lock()
      device.outbox.remove = remove
      await device.unlock(PIN)
      expect(await device.engine.library(), when).toMatchObject({ items: [], missing: [] })
      expect([device.outbox.list.size, device.outbox.parts.size]).toEqual([0, 0])
      expect(await device.engine.restoreBackup(files, false, ...options)).toMatchObject({
        restored: 0,
        deleted: 1,
      })
    }
  })

  it('does not lose its PIN to another vault from a storage', async () => {
    const storage = new FakeS3()
    const other = new Device(storage)
    const phrase = await other.create(PIN)
    const device = new Device(storage)
    device.local = true
    await device.create(PIN)
    device.lock()
    const { settings } = device
    const source = { from: 'storage', settings } as const
    await expect(device.engine.beginRecover(source, phrase)).rejects.toMatchObject({
      code: 'device_in_use',
    })
    device.lock()
    expect(await device.unlock(PIN)).toMatchObject({ local: true })
  })
})

describe('two devices with the same vault from a backup', () => {
  /** The second one has added a storage and uploaded the only item. */
  async function phoneAndTablet() {
    const { device: phone, phrase } = await newPhone()
    const data = randomBytes(2 * CHUNK)
    const { id, fileId } = await phone.seal(data, 'a.jpg')
    const files = await backUp(phone)
    const tablet = new Device(phone.storage)
    tablet.local = true
    await tablet.recover(phrase, PIN, { from: 'backup', files })
    await tablet.engine.restoreBackup(files, false, ...options)
    await tablet.engine.connectStorage(tablet.settings)
    await tablet.engine.library()
    expect(await tablet.engine.upload(fileId)).toBe(true)
    return { phone, tablet, phrase, files, data, id, fileId }
  }
  const losePart = ({ storage }: Device) => {
    const [name] = [...storage.objects.keys()].filter((key) => key.endsWith('/00001'))
    storage.objects.delete(name as string)
  }

  it('keep a copy until the storage really has every part', async () => {
    const { phone, tablet, data, fileId } = await phoneAndTablet()
    losePart(phone)
    await phone.engine.connectStorage(phone.settings)
    expect((await phone.engine.library()).items).toMatchObject([{ fileId, onlyHere: true }])
    expect(await phone.read(fileId)).toEqual(data)
    expect(await phone.engine.upload(fileId)).toBe(true)
    expect(phone.outbox.list.size).toBe(0)
    expect(await phone.read(fileId)).toEqual(data)
    expect(await tablet.read(fileId)).toEqual(data)
    // Also when an earlier attempt was cut short.
    const { fileId: next } = await phone.seal(randomBytes(2 * CHUNK), 'b.jpg')
    const { remove } = phone.outbox
    phone.outbox.remove = async () => {
      throw new Error('terminated')
    }
    await expect(phone.engine.upload(next)).rejects.toThrow()
    phone.outbox.remove = remove
    for (const key of phone.storage.objects.keys()) {
      if (key.endsWith('/00000')) phone.storage.objects.delete(key)
    }
    phone.lock()
    await phone.unlock(PIN)
    await phone.engine.library()
    expect(await phone.engine.upload(next)).toBe(true)
    await phone.read(next)
  })

  it('do not delete the original of the other one', async () => {
    const { phone, tablet, data, fileId, files } = await phoneAndTablet()
    await tablet.engine.deleteFile(fileId)
    await phone.engine.connectStorage(phone.settings)
    expect(await names(phone)).toEqual(['a.jpg'])
    expect(await phone.engine.upload(fileId)).toBe(true)
    expect(await names(phone)).toEqual(['a.jpg'])
    expect(await phone.read(fileId)).toEqual(data)
    expect(await phone.engine.library()).toMatchObject({ missing: [], returned: [] })

    // The tablet knows it under its new name, and does not take a second one.
    const result = await tablet.engine.restoreBackup(files, true, ...options)
    expect(result).toMatchObject({ present: 1, restored: 0 })
    const live = [...phone.storage.objects.keys()].filter((key) => key.endsWith('.1'))
    expect(live).toHaveLength(1)
  })

  it('agree on one name when both bring back the same item', async () => {
    const { phone, tablet, data, fileId, files } = await phoneAndTablet()
    await tablet.engine.deleteFile(fileId)
    await tablet.engine.restoreBackup(files, true, ...options)
    expect(await tablet.engine.upload(fileId)).toBe(true)
    await phone.engine.connectStorage(phone.settings)
    expect(await phone.engine.upload(fileId)).toBe(true)
    const live = [...phone.storage.objects.keys()].filter((key) => key.endsWith('.1'))
    expect(live).toHaveLength(1)
    expect(await phone.read(fileId)).toEqual(data)
    await phone.engine.deleteFile(fileId)
    expect(await phone.engine.library()).toMatchObject({ items: [], returned: [], missing: [] })
    expect(await tablet.engine.library()).toMatchObject({ items: [], returned: [], missing: [] })
  })

  it('prove a deletion of what the other one has uploaded', async () => {
    const { phone, tablet, fileId } = await phoneAndTablet()
    await phone.engine.connectStorage(phone.settings)
    await phone.engine.library()
    await phone.engine.deleteFile(fileId)
    for (const device of [phone, tablet]) {
      expect(await device.engine.library()).toMatchObject({ items: [], returned: [], missing: [] })
    }
  })

  it('give back to the storage what it has lost', async () => {
    const { tablet, files, data, fileId } = await phoneAndTablet()
    losePart(tablet)
    await expect(tablet.read(fileId)).rejects.toMatchObject({ code: 'not_found' })
    const restore = () => tablet.engine.restoreBackup(files, false, ...options)
    expect(await restore()).toMatchObject({ repaired: 1, present: 0 })
    expect(await tablet.engine.upload(fileId)).toBe(true)
    expect(await tablet.read(fileId)).toEqual(data)
    expect(await restore()).toMatchObject({ repaired: 0, present: 1 })
  })

  it('do not lose a restored item when a vault goes back to one device', async () => {
    const { phone, tablet, phrase, files, fileId } = await phoneAndTablet()
    await tablet.engine.deleteFile(fileId)
    await phone.engine.connectStorage(phone.settings)
    expect(await names(phone)).toEqual(['a.jpg'])
    phone.lock()
    phone.stored = undefined
    await phone.recover(phrase, PIN, { from: 'backup', files })
    expect(await names(phone)).toEqual(['a.jpg'])
    expect(phone.outbox.list.size).toBe(1)
  })
})

describe('a deletion, in a single step', () => {
  it('either happens or does not', async () => {
    const { device } = await newPhone()
    const data = randomBytes(CHUNK)
    const { fileId } = await device.seal(data)
    const { amend, remove } = device.outbox
    const fails = async () => {
      throw new DOMException('Connection lost', 'UnknownError')
    }
    device.outbox.amend = fails
    await expect(device.engine.deleteFile(fileId)).rejects.toThrow()
    device.outbox.amend = amend
    device.lock()
    await device.unlock(PIN)
    expect((await device.engine.library()).items).toHaveLength(1)
    expect(await device.read(fileId)).toEqual(data)

    device.outbox.remove = fails
    await device.engine.deleteFile(fileId)
    expect((await device.engine.library()).items).toEqual([])
    expect((await device.engine.vaultStatus()).usedBytes).toBe(0)
    device.outbox.remove = remove
    await device.engine.library()
    expect(device.outbox.parts.size).toBe(0)
  })

  it('leaves everything as it was when the storage cannot be told', async () => {
    const { device } = await newPhone()
    const { fileId } = await device.seal(randomBytes(CHUNK))
    const first = await device.secondWindow(PIN)
    await first.library()
    await device.engine.connectStorage(device.settings)
    await device.engine.library()
    await device.engine.upload(fileId)
    device.intercept = async () => {
      throw new TypeError('offline')
    }
    await expect(first.deleteFile(fileId)).rejects.toMatchObject({ code: 'offline' })
    device.intercept = (_, forward) => forward()
    device.lock()
    await device.unlock(PIN)
    expect(await device.engine.library()).toMatchObject({ items: [{ fileId }], returned: [] })
  })

  it('also reaches an item that an earlier storage has heard of', async () => {
    const { device } = await newPhone()
    const { fileId } = await device.seal(randomBytes(CHUNK))
    await device.outbox.amend(fileId, (entry) => ({ ...entry, announced: true }))
    const { remove } = device.outbox
    device.outbox.remove = () => new Promise(() => {})
    void device.engine.deleteFile(fileId)
    await new Promise((resolve) => setTimeout(resolve, 30))
    device.outbox.remove = remove
    device.lock()
    await device.unlock(PIN)
    expect(await device.engine.library()).toMatchObject({ items: [], missing: [] })
  })

  it('is not undone by another window that adds a storage', async () => {
    const { device } = await newPhone()
    const { fileId } = await device.seal(randomBytes(CHUNK))
    const first = await device.secondWindow(PIN)
    await first.library()
    await device.engine.library()
    const { remove } = device.outbox
    device.outbox.remove = () => new Promise(() => {})
    void first.deleteFile(fileId)
    await new Promise((resolve) => setTimeout(resolve, 30))
    device.outbox.remove = remove
    await device.engine.connectStorage(device.settings)
    await expect(device.engine.upload(fileId)).resolves.toBe(false)
    expect(await device.engine.library()).toMatchObject({ items: [], returned: [], missing: [] })
    expect([...device.storage.objects.keys()].filter((key) => key.includes('/files/'))).toEqual([])
    expect(device.outbox.list.size).toBe(0)
  })
})

describe('what else the second review found', () => {
  it('repairs an item whose record is damaged', async () => {
    const { device } = await newPhone()
    const data = randomBytes(CHUNK)
    const { fileId } = await device.seal(data)
    const files = await backUp(device)
    const { sealed } = device.outbox.list.get(fileId) as { sealed: { record: string } }
    const middle = sealed.record.length / 2
    const other = sealed.record[middle] === 'A' ? 'B' : 'A'
    sealed.record = sealed.record.slice(0, middle) + other + sealed.record.slice(middle + 1)
    device.lock()
    await device.unlock(PIN)
    expect(await device.engine.library()).toMatchObject({ items: [], damaged: 1 })
    const result = await device.engine.restoreBackup(files, false, ...options)
    expect(result).toMatchObject({ repaired: 1, present: 0 })
    expect(await device.engine.library()).toMatchObject({ items: [{ fileId }], damaged: 0 })
    expect(await device.read(fileId)).toEqual(data)
  })

  it('does not call the last copy of something bad', async () => {
    const { device } = await newPhone()
    const { fileId } = await device.seal(randomBytes(CHUNK))
    const files = await backUp(device)
    await device.engine.deleteFile(fileId)
    const result = await device.engine.checkBackup(files, ...options)
    expect(result).toMatchObject({ confirmed: 0, damaged: 0, gone: 1, cutOff: false })
  })

  it('checks what it has written, not what a viewer still holds', async () => {
    const { device } = await newPhone()
    const { fileId } = await device.seal(randomBytes(CHUNK))
    const [file] = (await backUp(device)) as [Blob]
    const first = await device.secondWindow(PIN)
    await first.library()
    await first.verifyFile(fileId)
    await device.engine.library()
    await device.engine.deleteFile(fileId)
    const bad = [await damage(file, /\/manifest$/)]
    expect(await first.restoreBackup(bad, true, ...options)).toMatchObject({
      restored: 0,
      damaged: 1,
    })
  })

  it('does not shut out uploads that never ended', async () => {
    const { device, phrase } = await newPhone()
    const { fileId } = await device.seal(randomBytes(CHUNK))
    await device.engine.connectStorage(device.settings)
    device.lock()
    device.stored = undefined
    expect(await device.engine.status()).toMatchObject({ onDevice: false, waiting: 1 })
    await expect(device.create(PIN)).rejects.toMatchObject({ code: 'device_in_use' })
    const other = await newPhone()
    await other.device.seal(randomBytes(10))
    const files = await backUp(other.device)
    await expect(
      device.engine.beginRecover({ from: 'backup', files }, other.phrase),
    ).rejects.toMatchObject({ code: 'device_in_use' })
    device.local = false
    await device.recover(phrase, PIN)
    await device.engine.library()
    expect(await device.engine.upload(fileId)).toBe(true)
    device.lock()
    device.stored = undefined
    device.local = true
    await device.create(PIN)
  })

  it('deletes uploads that never ended only on request', async () => {
    const { device } = await newPhone()
    await device.seal(randomBytes(CHUNK))
    await device.engine.connectStorage(device.settings)
    device.lock()
    device.stored = undefined
    await device.engine.eraseLocalVault()
    expect([device.outbox.list.size, device.outbox.parts.size]).toEqual([0, 0])
    expect(await device.engine.status()).toMatchObject({ waiting: 0 })
  })

  it('does not mix up an item with one of its earlier names', async () => {
    const { device } = await newPhone()
    const { fileId } = await device.seal(randomBytes(CHUNK))
    const files = await backUp(device)
    await device.engine.deleteFile(fileId)
    const restore = () => device.engine.restoreBackup(files, true, ...options)
    expect(await restore()).toMatchObject({ restored: 1 })
    await device.outbox.amend(fileId, (entry) => ({
      ...entry,
      sealed: { parts: entry.sealed?.parts ?? [], record: 'A'.repeat(200) },
    }))
    expect(await restore()).toMatchObject({ damaged: 1, repaired: 0 })
  })

  it('lets a second window add the same storage, but no other one', async () => {
    const { device } = await newPhone()
    const first = await device.secondWindow(PIN)
    const second = await device.secondWindow(PIN)
    await device.engine.connectStorage(device.settings)
    await first.connectStorage(device.settings)
    expect((await first.library()).local).toBe(false)
    const elsewhere = { ...device.settings, url: `${device.settings.url}-2` }
    await expect(second.connectStorage(elsewhere)).rejects.toMatchObject({ code: 'conflict' })
  })

  it('notices that a backup in between was not chosen', async () => {
    const { device, phrase } = await newPhone()
    const sets: Blob[][] = []
    for (const name of ['a.jpg', 'b.jpg', 'c.jpg']) {
      await device.seal(randomBytes(10), name)
      const files = await backUp(device, false)
      await device.engine.checkBackup(files, ...options)
      sets.push(files)
    }
    const phone = new Device(new FakeS3())
    phone.local = true
    const [one, two, three] = sets as [Blob[], Blob[], Blob[]]
    await phone.recover(phrase, PIN, { from: 'backup', files: one })
    const restore = (files: Blob[]) => phone.engine.restoreBackup(files, false, ...options)
    expect(await restore([...one, ...three])).toMatchObject({ restored: 2, lacking: 1 })
    expect(await restore(two)).toMatchObject({ restored: 1, lacking: 0 })
    expect(await restore(three)).toMatchObject({ present: 1, lacking: 0 })
  })
})
