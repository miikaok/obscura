// Shows what the PIN limit is worth, and against whom. Two of these tests succeed
// as an attacker: docs/pin-limit.md says so, and what protects against that.
import { randomBytes } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { FakeS3 } from '../../../tests/support/s3'
import { admit, attemptState } from '../src/attempts'
import { deviceWrapKey, unwrapVaultKeyForDevice } from '../src/keys'
import { cheapPinKey, Device, digits } from './device'

const PIN = '482915'
const MINUTE = 60_000

async function vault() {
  const device = new Device(new FakeS3())
  const phrase = await device.create(PIN)
  if (!device.stored) throw new Error('nothing stored')
  device.lock()
  return { device, stored: device.stored, phrase }
}

describe('someone who tries PINs in the app', () => {
  it('has to wait longer and longer, and ends with nothing after ten', async () => {
    const { device, phrase } = await vault()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const waits: number[] = []
      for (let guess = 1; guess < 10; guess++) {
        const error = await device.unlock(String(100_000 + guess)).catch((reason) => reason)
        expect(error).toMatchObject({ code: 'pin_incorrect', attempts: { remaining: 10 - guess } })
        const { waitMs } = error.attempts
        waits.push(waitMs / MINUTE)
        if (!waitMs) continue
        // Not even the right one, and asking costs nothing.
        vi.setSystemTime(Date.now() + waitMs - 1)
        await expect(device.unlock(PIN)).rejects.toMatchObject({
          code: 'pin_wait',
          attempts: { remaining: 10 - guess, waitMs: 1 },
        })
        vi.setSystemTime(Date.now() + 1)
      }
      expect(waits).toEqual([0, 0, 0, 0, 1, 5, 15, 60, 240])
      await expect(device.unlock('111111')).rejects.toMatchObject({ code: 'enrollment_destroyed' })
      await expect(device.unlock(PIN)).rejects.toMatchObject({ code: 'not_enrolled' })
      expect([device.stored, device.attempts]).toEqual([undefined, undefined])
      await device.recover(phrase, PIN)
    } finally {
      vi.useRealTimers()
    }
  })

  it('gains nothing by ending the app before the answer', async () => {
    const { device } = await vault()
    const real = crypto.subtle.unwrapKey.bind(crypto.subtle)
    const counted: (number | undefined)[] = []
    const spy = vi.spyOn(crypto.subtle, 'unwrapKey').mockImplementation(((...args: never[]) => {
      counted.push(device.attempts?.failures)
      return (real as (...all: never[]) => Promise<CryptoKey>)(...args)
    }) as typeof crypto.subtle.unwrapKey)
    try {
      await expect(device.unlock('111111')).rejects.toMatchObject({ code: 'pin_incorrect' })
    } finally {
      spy.mockRestore()
    }
    expect(counted).toEqual([1])
  })

  it('cannot use a wait that ended with the app as an extra attempt', async () => {
    const { device } = await vault()
    device.attempts = { failures: 10, lastMs: 0 }
    await expect(device.unlock(PIN)).rejects.toMatchObject({ code: 'enrollment_destroyed' })
    expect(device.stored).toBeUndefined()
  })

  it('is reported to the owner, whose right PIN starts the count again', async () => {
    const { device } = await vault()
    for (const pin of ['111111', '222222', '333333']) {
      await expect(device.unlock(pin)).rejects.toMatchObject({ code: 'pin_incorrect' })
    }
    expect(await device.unlock(PIN)).toEqual({ failuresBefore: 3, local: false })
    device.lock()
    expect(await device.unlock(PIN)).toEqual({ failuresBefore: 0, local: false })
  })

  it('does not lock the owner out for longer by setting the clock back', () => {
    const attempts = { failures: 6, lastMs: 1_000 * MINUTE }
    expect(attemptState(attempts, 0).waitMs).toBe(5 * MINUTE)
    expect(admit(attempts, 1_005 * MINUTE).admitted).toBe(true)
  })
})

describe('someone who copies the storage of the browser', () => {
  it('gets all attempts back by putting the copy back', async () => {
    const { device, stored } = await vault()
    for (let guess = 0; guess < 25; guess++) {
      await expect(device.unlock(String(100_000 + guess))).rejects.toThrow()
      device.stored = stored
      device.attempts = undefined
    }
    await device.unlock(PIN)
  })

  it('needs no attempts at all if the passkey can be used as well', async () => {
    const { device, stored } = await vault()
    const { deviceKey, enrollmentId, salt, wrappedVaultKey, vaultId } = stored
    const prf = await device.prf(stored.credentialId, stored.prfSalt)
    const open = async (pin: string) => {
      const pinKey = cheapPinKey(digits(pin), salt)
      const key = await deviceWrapKey({ pinKey, deviceKey, prf }, { enrollmentId, salt })
      return unwrapVaultKeyForDevice(key, vaultId, enrollmentId, wrappedVaultKey)
    }
    await expect(open('482914')).rejects.toThrow()
    await open(PIN)
  })

  it('gets nowhere while the passkey keeps its secret, even knowing the PIN', async () => {
    const { stored } = await vault()
    const { deviceKey, enrollmentId, salt, wrappedVaultKey, vaultId } = stored
    const prf = new Uint8Array(randomBytes(32))
    const pinKey = cheapPinKey(digits(PIN), salt)
    const key = await deviceWrapKey({ pinKey, deviceKey, prf }, { enrollmentId, salt })
    await expect(
      unwrapVaultKeyForDevice(key, vaultId, enrollmentId, wrappedVaultKey),
    ).rejects.toThrow()
  })
})
