// Shows what the PIN limit on the server is worth, and against whom. The first two
// tests succeed as an attacker: docs/pin-limit.md says so, and what would help.
import { createHash, randomBytes } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { type Api, startApi } from '../../../apps/api/tests/harness'
import { fromBase64Url, toBase64Url } from '../src/bytes'
import { bindPin, deviceWrapKey, unwrapVaultKeyForDevice } from '../src/keys'
import { cheapPinKey, Device, digits } from './device'

const PIN = '482915'
let api: Api
beforeAll(async () => {
  api = await startApi()
})
afterAll(() => api.mf.dispose())

const enrollment = async (id: string) => {
  const row = await api.db
    .prepare('SELECT share, pin_verifier FROM enrollments WHERE id = ?')
    .bind(id)
    .first<{ share: string; pin_verifier: string }>()
  if (!row) throw new Error('no enrollment')
  return row
}

async function vault() {
  const device = new Device(api)
  await device.create(PIN)
  if (!device.stored) throw new Error('nothing stored')
  return { device, stored: device.stored, id: toBase64Url(device.stored.enrollmentId) }
}

it('does not hold against whoever can restore the database', async () => {
  const { device, id } = await vault()
  await device.import(randomBytes(100))
  const { share } = await enrollment(id)
  const rewind = () =>
    api.db
      .prepare('UPDATE enrollments SET failures = 0, retry_at = 0, share = ? WHERE id = ?')
      .bind(share, id)
      .run()

  for (let guess = 0; guess < 25; guess++) {
    device.lock()
    await expect(device.unlock(String(100_000 + guess))).rejects.toThrow()
    await rewind()
  }
  device.lock()
  await device.unlock(PIN)
  expect((await device.engine.library()).items).toHaveLength(1)
})

it('does not matter to someone with the phone, the passkey and the database', async () => {
  const { device, stored, id } = await vault()
  const { deviceKey, enrollmentId, salt, wrappedVaultKey, vaultId } = stored
  const { share, pin_verifier } = await enrollment(id)
  const { prf } = await device.sign(stored.credentialId, stored.prfSalt, new Uint8Array(32))

  const open = async (pin: string) => {
    const pinKey = cheapPinKey(digits(pin), salt)
    const { boundPin, proof } = await bindPin({ pinKey, deviceKey, enrollmentId, salt, prf })
    if (createHash('sha256').update(proof).digest('base64url') !== pin_verifier) return false
    const key = await deviceWrapKey(boundPin, prf, fromBase64Url(share), salt)
    await unwrapVaultKeyForDevice(key, vaultId, enrollmentId, wrappedVaultKey)
    return true
  }
  expect(await open('482914')).toBe(false)
  expect(await open(PIN)).toBe(true)
})

it('is not needed while the passkey keeps its secret, even if the PIN is known', async () => {
  const { stored, id } = await vault()
  const { deviceKey, enrollmentId, salt, wrappedVaultKey, vaultId } = stored
  const prf = new Uint8Array(randomBytes(32))
  const pinKey = cheapPinKey(digits(PIN), salt)
  const { boundPin } = await bindPin({ pinKey, deviceKey, enrollmentId, salt, prf })
  const key = await deviceWrapKey(boundPin, prf, fromBase64Url((await enrollment(id)).share), salt)
  await expect(
    unwrapVaultKeyForDevice(key, vaultId, enrollmentId, wrappedVaultKey),
  ).rejects.toThrow()
})
