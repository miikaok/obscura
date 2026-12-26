// Checks the browser implementation (WASM core plus Web Crypto) against vectors
// produced by an independent implementation (RustCrypto).
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { type Bytes, toHex } from '../src/bytes'
import { core, FileContext, ItemRecord, Kind, Manifest } from '../src/core'
import {
  bindPin,
  deriveFileKeys,
  deriveRecoveryKeys,
  deriveVaultKeys,
  deviceWrapKey,
  importSecret,
  label,
  openFileKey,
  openFileObject,
  openMemory,
  openRecord,
  sealFileObject,
  unwrapVaultKeyForDevice,
  unwrapVaultKeyForRecovery,
} from '../src/keys'

const v = JSON.parse(readFileSync(new URL('../../../vectors/obs-v1.json', import.meta.url), 'utf8'))
const hex = (text: string): Bytes => Uint8Array.from(Buffer.from(text, 'hex'))
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest()

function sample(length: number, seed: number): Bytes {
  const blocks: Buffer[] = []
  let block = sha(Uint8Array.of(seed))
  for (let size = 0; size < length; size += 32) {
    blocks.push(block)
    block = sha(block)
  }
  return Uint8Array.from(Buffer.concat(blocks).subarray(0, length))
}

const context = () =>
  new FileContext(hex(v.file.file_id), 1, v.file.original_len, v.file.chunk_size)

describe('published vectors', () => {
  it('labels', () => {
    const names = Object.entries(v.labels as Record<string, string>)
    expect(names).toHaveLength(13)
    for (const [name, text] of names) {
      const key = (name[0]?.toLowerCase() + name.slice(1)) as Parameters<typeof label>[0]
      expect(new TextDecoder().decode(label(key))).toBe(text)
    }
  })

  it('file chunks, manifest and thumbnail are sealed to identical bytes', async () => {
    const ctx = context()
    const keys = await deriveFileKeys(await importSecret(hex(v.file.file_key)), ctx)
    const original = sample(v.file.original_len, v.file.original_seed)
    expect(sha(original).toString('hex')).toBe(v.file.original_sha256)
    for (const chunk of v.file.chunks) {
      const offset = ctx.chunkOffset(chunk.index)
      const payload = original.subarray(offset, offset + ctx.chunkLength(chunk.index))
      const frame = new Uint8Array(ctx.paddedLength(payload.length))
      frame.set(payload)
      expect(toHex(ctx.aad(Kind.Chunk, chunk.index))).toBe(chunk.aad)
      const object = await sealFileObject(keys, ctx, Kind.Chunk, chunk.index, frame)
      expect(object.length).toBe(chunk.sealed_len)
      expect(toHex(object.subarray(0, 20))).toBe(chunk.header)
      expect(sha(object).toString('hex')).toBe(chunk.sha256)
    }
    const sealed = await sealFileObject(keys, ctx, Kind.Manifest, 0, hex(v.file.manifest))
    expect(toHex(sealed)).toBe(v.file.sealed_manifest)
    const thumbnail = await sealFileObject(keys, ctx, Kind.Thumbnail, 0, hex(v.file.thumbnail))
    expect(toHex(thumbnail)).toBe(v.file.sealed_thumbnail)
    const opened = await openFileObject(keys, ctx, Kind.Manifest, 0, sealed)
    const manifest = new Manifest(opened, hex(v.file.file_id), 1)
    expect(toHex(manifest.digest)).toBe(v.file.original_sha256)
  })

  it('record and wrapped file key', async () => {
    const vault = await deriveVaultKeys(
      await importSecret(hex(v.vault.vault_key)),
      hex(v.vault.vault_id),
    )
    const plain = await openRecord(vault, hex(v.record.record_id), 1, hex(v.record.sealed))
    expect(toHex(plain)).toBe(v.record.plaintext)
    const record = ItemRecord.decode(plain)
    expect(record.name).toBe(v.record.name)
    expect(record.createdMs).toBe(v.record.created_ms)
    const { record_id, deleted_revision, sealed_deletion } = v.record
    const deletion = hex(sealed_deletion)
    expect(await openRecord(vault, hex(record_id), deleted_revision, deletion)).toHaveLength(0)
    await expect(openRecord(vault, hex(record_id), 1, deletion)).rejects.toThrow('integrity')
    expect(toHex(await openMemory(vault, hex(v.memory.sealed)))).toBe(v.memory.plaintext)
    const ctx = context()
    const wrapped = record.wrappedKey as Uint8Array
    const keys = await openFileKey(vault, wrapped, hex(v.file.file_id), 1, ctx)
    const sealed = await sealFileObject(keys, ctx, Kind.Manifest, 0, hex(v.file.manifest))
    expect(toHex(sealed)).toBe(v.file.sealed_manifest)
  })

  it('unlock', async () => {
    const u = v.unlock
    const { memory_kib, passes, lanes } = u.argon2id
    const pin = new TextEncoder().encode(u.pin)
    const pinKey = core.derivePinKey(pin, hex(u.salt), memory_kib, passes, lanes) as Bytes
    expect(toHex(pinKey)).toBe(u.pin_key)
    const deviceKey = await crypto.subtle.importKey(
      'raw',
      hex(u.device_key),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    )
    const enrollmentId = hex(u.enrollment_id)
    const salt = hex(u.salt)
    const prf = hex(u.prf_output)
    const { boundPin, proof } = await bindPin({ pinKey, deviceKey, enrollmentId, salt, prf })
    expect(toHex(boundPin)).toBe(u.bound_pin)
    expect(toHex(proof)).toBe(u.pin_proof)
    const key = await deviceWrapKey(boundPin, hex(u.prf_output), hex(u.server_share), salt)
    const vaultId = hex(v.vault.vault_id)
    const wrapped = hex(u.wrapped_vault_key)
    const vaultKey = await unwrapVaultKeyForDevice(key, vaultId, enrollmentId, wrapped)
    const { record } = await deriveVaultKeys(vaultKey, vaultId)
    expect(record.extractable).toBe(false)
  })

  it('recovery', async () => {
    const recovery = await deriveRecoveryKeys(hex(v.recovery.secret))
    expect(toHex(recovery.id)).toBe(v.recovery.id)
    expect(toHex(recovery.proof)).toBe(v.recovery.proof)
    const wrapped = hex(v.recovery.wrapped_vault_key)
    const key = await unwrapVaultKeyForRecovery(recovery, hex(v.vault.vault_id), wrapped)
    expect(toHex(key)).toBe(v.vault.vault_key)
  })

  it('padding and ranges', () => {
    const plan = new FileContext(new Uint8Array(16), 1, v.ranges.original_len, v.ranges.chunk_size)
    for (const [length, padded] of v.padding.cases) expect(plan.paddedLength(length)).toBe(padded)
    for (const { start, end, slices } of v.ranges.cases) {
      expect([...plan.mapRange(start, end)]).toEqual(slices.flat())
    }
  })
})
