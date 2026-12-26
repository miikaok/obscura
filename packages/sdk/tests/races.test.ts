// Two devices, two windows or a dishonest storage at the worst moment. Each of
// these lost, revived or hid something before it was fixed.
import { randomBytes } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { FakeS3 } from '../../../tests/support/s3'
import { CHUNK, Device, type Exchange } from './device'

const PIN = '427193'
const OTHER_PIN = '862540'

async function twoDevices() {
  const storage = new FakeS3()
  const device = new Device(storage)
  const phrase = await device.create(PIN)
  const other = new Device(storage)
  await other.recover(phrase, OTHER_PIN)
  return { storage, device, other }
}

const writes = ({ method, path }: Exchange, revision: number) =>
  method === 'PUT' && path.endsWith(`.${revision}`)
const looksUp = ({ path }: Exchange) => /records%2F[\w-]{22}\.$/.test(path)
const partsIn = (storage: FakeS3) =>
  [...storage.objects.keys()].filter((key) => key.includes('/files/'))
const lose = (): never => {
  throw new TypeError('offline')
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))

function gate() {
  let open = () => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

/** Everything is uploaded, but the connection drops before the publishing. */
async function almostPublished(device: Device, data: Uint8Array): Promise<string> {
  const { fileId } = await device.seal(data)
  device.intercept = async (exchange, forward) => (writes(exchange, 1) ? lose() : forward())
  await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'offline' })
  device.intercept = (_, forward) => forward()
  return fileId
}

describe('giving up an import while it is published', () => {
  it('keeps the only copy when the connection drops after the new name', async () => {
    const { storage, device, other } = await twoDevices()
    const data = randomBytes(2 * CHUNK)
    const fileId = await almostPublished(device, data)
    await other.engine.library()
    let cancelled = false
    device.intercept = async (exchange, forward) => {
      if (writes(exchange, 1) && !cancelled) {
        cancelled = true
        await other.engine.cancelImport(fileId)
        await vi.waitFor(() => expect(partsIn(storage)).toEqual([]))
      }
      // The old name is about to be deleted.
      return writes(exchange, 2) ? lose() : forward()
    }
    await expect(device.engine.upload(fileId)).rejects.toMatchObject({ code: 'offline' })
    device.intercept = (_, forward) => forward()
    device.lock()
    await device.unlock(PIN)

    const { items } = await device.engine.library()
    expect(items).toMatchObject([{ fileId, onlyHere: true }])
    expect(device.outbox.list.size).toBe(1)
    expect((await device.read(fileId)).equals(data)).toBe(true)
    expect(await device.engine.upload(fileId)).toBe(true)
    expect((await other.engine.library()).items).toHaveLength(1)
    expect((await other.read(fileId)).equals(data)).toBe(true)
  })

  it.each(['another device', 'the uploading device'])(
    'keeps the item when %s already removes the parts',
    async (who) => {
      const { storage, device, other } = await twoDevices()
      const data = randomBytes(2 * CHUNK)
      const fileId = await almostPublished(device, data)
      await other.engine.library()
      let third = device
      if (who === 'another device') {
        third = new Device(storage, other.passkey)
        third.stored = other.stored
        await third.unlock(OTHER_PIN)
      }
      const [publish, publishing, look, looking, remove, removing, confirm] = Array.from(
        { length: 7 },
        gate,
      ) as [Gate, Gate, Gate, Gate, Gate, Gate, Gate]
      const holdRemoval = async (exchange: Exchange, forward: () => Promise<Response>) => {
        if (exchange.method === 'DELETE' && exchange.path.includes('/files/')) {
          removing.open()
          await remove.opened
        }
        return forward()
      }
      third.intercept = holdRemoval
      let published = false
      device.intercept = async (exchange, forward) => {
        if (writes(exchange, 1) && !published) {
          published = true
          publishing.open()
          await publish.opened
        } else if (looksUp(exchange) && published) await confirm.opened
        return holdRemoval(exchange, forward)
      }
      let declared = false
      other.intercept = async (exchange, forward) => {
        if (writes(exchange, 3)) declared = true
        if (looksUp(exchange) && declared) {
          looking.open()
          await look.opened
        }
        return forward()
      }

      const upload = device.engine.upload(fileId)
      await publishing.opened
      const cancel = other.engine.cancelImport(fileId)
      await looking.opened
      // Sees the cancellation and nothing published, so the clearing begins.
      if (third === device) confirm.open()
      await third.engine.library()
      await removing.opened
      publish.open()
      await vi.waitFor(() =>
        expect([...storage.objects.keys()].some((key) => key.endsWith('.1'))).toBe(true),
      )
      look.open()
      await cancel
      confirm.open()
      expect(await upload).toBe(true)
      remove.open()
      await settle()

      device.lock()
      await device.unlock(PIN)
      expect((await device.engine.library()).items).toHaveLength(1)
      expect((await device.read(fileId)).equals(data)).toBe(true)
    },
  )
})
type Gate = ReturnType<typeof gate>

describe('two windows of one browser', () => {
  async function twoWindows(device: Device) {
    const first = device.engine
    device.lock()
    await device.unlock(PIN)
    return { first, second: device.engine }
  }

  it('delete an item for good that only the other one knows to be uploaded', async () => {
    const { device, other } = await twoDevices()
    const { fileId } = await device.seal(randomBytes(CHUNK))
    const { first, second } = await twoWindows(device)
    await second.library()
    expect(await first.upload(fileId)).toBe(true)
    await second.deleteFile(fileId)
    expect((await other.engine.library()).items).toEqual([])
  })

  it('do not discard an import that the other one has finished', async () => {
    const { device } = await twoDevices()
    const data = randomBytes(CHUNK)
    const source = { file: new Blob([data]), name: 'x.heic', mime: 'image/heic', createdMs: 1 }
    const fileId = await device.engine.createImport(source)
    const { first, second } = await twoWindows(device)
    expect((await second.library()).unfinished).toHaveLength(1)
    await first.seal(fileId, { width: 1, height: 1, durationMs: 0 })
    await second.cancelImport(fileId)
    expect((await second.library()).items).toMatchObject([{ fileId, onlyHere: true }])
    expect((await device.read(fileId)).equals(data)).toBe(true)
  })

  it('upload an item once', async () => {
    const { storage, device } = await twoDevices()
    const data = randomBytes(3 * CHUNK)
    const { fileId } = await device.seal(data)
    const { first, second } = await twoWindows(device)
    await second.library()
    device.traffic.length = 0
    const both = gate()
    device.intercept = async (exchange, forward) => {
      if (exchange.method === 'PUT') await both.opened
      return forward()
    }
    const uploads = Promise.all([first.upload(fileId), second.upload(fileId)])
    await settle()
    both.open()
    expect(await uploads).toEqual([true, true])
    const sent = device.traffic.filter(
      ({ method, path }) => method === 'PUT' && /\d{5}$/.test(path),
    )
    expect(sent).toHaveLength(3)
    expect(device.outbox.list.size).toBe(0)
    expect(partsIn(storage)).toHaveLength(5)
    expect((await device.read(fileId)).equals(data)).toBe(true)
  })

  it('keep the only copy when it gets a new name while the library loads', async () => {
    const { device, other } = await twoDevices()
    const data = randomBytes(2 * CHUNK)
    const fileId = await almostPublished(device, data)
    await other.engine.library()
    const { first, second } = await twoWindows(device)
    const [cancel, cancelling, check, checking, list, listing, clear, clearing] = Array.from(
      { length: 8 },
      gate,
    ) as [Gate, Gate, Gate, Gate, Gate, Gate, Gate, Gate]
    const wait = async (reached: Gate, go: Gate) => {
      reached.open()
      await go.opened
    }
    other.intercept = async (exchange, forward) => {
      if (writes(exchange, 3)) await wait(cancelling, cancel)
      return forward()
    }
    let published = false
    device.intercept = async (exchange, forward) => {
      if (writes(exchange, 1)) published = true
      else if (looksUp(exchange) && published) await wait(checking, check)
      else if (writes(exchange, 2)) await wait(clearing, clear)
      const response = await forward()
      if (/records%2F$/.test(exchange.path)) await wait(listing, list)
      return response
    }
    const cancelled = other.engine.cancelImport(fileId)
    await cancelling.opened
    const uploaded = first.upload(fileId)
    await checking.opened
    const loaded = second.library()
    await listing.opened
    cancel.open()
    await cancelled
    check.open()
    await clearing.opened
    list.open()
    await loaded
    expect(device.outbox.list.size).toBe(1)
    clear.open()
    expect(await uploaded).toBe(true)
    expect((await other.engine.library()).items).toHaveLength(1)
    expect((await other.read(fileId)).equals(data)).toBe(true)
  })

  it('remember what either of them has seen, and what was accepted', async () => {
    const { storage, device } = await twoDevices()
    const { first, second } = await twoWindows(device)
    await Promise.all([first.library(), second.library()])
    const seal = async (engine: typeof first, name: string) => {
      const file = new Blob([randomBytes(100)])
      const id = await engine.createImport({ file, name, mime: 'image/heic', createdMs: 1 })
      await engine.seal(id, { width: 1, height: 1, durationMs: 0 })
      await engine.upload(id)
    }
    await seal(first, 'one.heic')
    await seal(second, 'two.heic')
    for (const key of storage.objects.keys()) if (key.endsWith('.1')) storage.objects.delete(key)
    device.lock()
    await device.unlock(PIN)
    expect((await device.engine.library()).missing).toHaveLength(2)
    await device.engine.acceptChanges()
    await seal(first, 'three.heic')
    device.lock()
    await device.unlock(PIN)
    expect((await device.engine.library()).missing).toEqual([])
  })

  it('cannot bring back an enrollment by replacing its storage key', async () => {
    const { storage, device } = await twoDevices()
    storage.keys.set('NEW', 'new-secret')
    device.intercept = async ({ method, path }, forward) => {
      // The other window has just used up the last PIN attempt.
      if (method === 'GET' && path === 'vault') device.stored = undefined
      return forward()
    }
    await expect(device.engine.replaceAccessKey('NEW', 'new-secret')).rejects.toMatchObject({
      code: 'not_enrolled',
    })
    expect(device.stored).toBeUndefined()
  })
})

describe('a dishonest or broken storage', () => {
  const only = (storage: FakeS3, ending: string) =>
    [...storage.objects].find(([key]) => key.endsWith(ending)) as [string, Buffer]

  it('cannot use a real cancellation to have a finished item removed', async () => {
    const { storage, device, other } = await twoDevices()
    const data = randomBytes(2 * CHUNK)
    const fileId = await almostPublished(device, data)
    await other.engine.library()
    other.intercept = async (exchange, forward) => {
      // Published just before the cancellation arrives. Both stay.
      if (writes(exchange, 3)) expect(await device.engine.upload(fileId)).toBe(true)
      return forward()
    }
    await other.engine.cancelImport(fileId)
    expect((await other.engine.library()).items).toHaveLength(1)

    const [key, record] = only(storage, '.1')
    storage.objects.delete(key)
    for (const engine of [device.engine, other.engine]) {
      expect((await engine.library()).missing).toHaveLength(1)
      await engine.vaultStatus()
    }
    await settle()
    storage.objects.set(key, record)
    expect((await device.engine.library()).items).toHaveLength(1)
    expect((await device.read(fileId)).equals(data)).toBe(true)
  })

  it('cannot pass off a missing item as an unfinished import', async () => {
    const { storage, device } = await twoDevices()
    const { fileId } = await device.import(randomBytes(CHUNK))
    const draft = device.traffic.find((exchange) => writes(exchange, 0)) as Exchange
    storage.objects.set(draft.path, draft.body)
    storage.objects.delete(only(storage, '.1')[0])
    device.lock()
    await device.unlock(PIN)
    expect(await device.engine.library()).toMatchObject({ missing: [{}], unfinished: [] })
    await device.engine.cancelImport(fileId)
    await settle()
    expect(partsIn(storage)).toHaveLength(3)
  })

  it('hides no more than the record it cannot deliver', async () => {
    const { storage, device, other } = await twoDevices()
    await device.import(randomBytes(CHUNK))
    await device.import(randomBytes(CHUNK))
    const [bad] = only(storage, '.1')
    let status = 500
    storage.before = async ({ method, url }) =>
      method === 'GET' && url.endsWith(bad) && status !== 200
        ? new Response('<Error><Code>Broken</Code></Error>', { status })
        : undefined
    for (status of [500, 403]) {
      expect(await other.engine.library()).toMatchObject({ items: [{}], damaged: 1 })
    }
    status = 200
    expect(await other.engine.library()).toMatchObject({ items: [{}, {}], damaged: 0 })
  })

  it('is not believed when everything fails', async () => {
    const { storage, device, other } = await twoDevices()
    for (let count = 0; count < 7; count++) await device.import(randomBytes(100))
    storage.before = async ({ method, url }) =>
      method === 'GET' && url.endsWith('.1') ? new Response(null, { status: 500 }) : undefined
    await expect(other.engine.library()).rejects.toMatchObject({ code: 'internal' })
  })

  it.each([
    [
      'without the way to the rest',
      '<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>',
    ],
    ['that is something else', '<html>Welcome</html>'],
  ])('cannot pass off a list %s as complete', async (_, answer) => {
    const { storage, device } = await twoDevices()
    storage.after = async ({ url }) =>
      url.includes('list-type') ? new Response(answer) : undefined
    await expect(device.engine.library()).rejects.toMatchObject({ code: 'internal' })
  })

  it('may get a better key, which is used for deleting at once', async () => {
    const { storage, device } = await twoDevices()
    const first = await device.import(randomBytes(CHUNK))
    const second = await device.import(randomBytes(CHUNK))
    storage.mayDelete = false
    await device.engine.deleteFile(first.fileId)
    await settle()
    storage.mayDelete = true
    storage.keys.set('NEW', 'new-secret')
    await device.engine.replaceAccessKey('NEW', 'new-secret')
    await device.engine.deleteFile(second.fileId)
    await device.engine.library()
    await settle()
    expect(partsIn(storage)).toEqual([])
  })

  it('gets more time when the connection is slow', async () => {
    const { device } = await twoDevices()
    const { fileId } = await device.seal(randomBytes(CHUNK))
    const limits = vi.spyOn(AbortSignal, 'timeout')
    let slow = 5
    device.intercept = async (exchange, forward) => {
      if (exchange.path.endsWith('/00000') && slow-- > 0) {
        throw new DOMException('Too slow', 'TimeoutError')
      }
      return forward()
    }
    expect(await device.engine.upload(fileId)).toBe(true)
    const minutes = limits.mock.calls.map(([ms]) => ms / 60_000)
    limits.mockRestore()
    expect(minutes[0]).toBe(2)
    expect(Math.max(...minutes)).toBe(16)
  })
})
