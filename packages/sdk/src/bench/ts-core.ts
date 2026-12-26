// TypeScript stand-in for the integrity part of the Rust core. It exists only
// so the benchmark can compare the two around the same Web Crypto calls.
import { sha256 } from '@noble/hashes/sha2.js'
import type { FileContext, ImporterLike, IntegrityCore, Manifest, VerifierLike } from '../core'

const HEADER_LENGTH = 75
const ENTRY_LENGTH = 37

class Absorber {
  readonly hash = sha256.create()
  #next = 0

  constructor(private readonly context: FileContext) {}

  add(index: number, original: Uint8Array): void {
    if (index !== this.#next) throw new Error('chunk out of order')
    if (original.length !== this.context.chunkLength(index)) throw new Error('length mismatch')
    this.hash.update(original)
    this.#next++
  }

  finish(): Uint8Array {
    if (this.#next !== this.context.chunkCount) throw new Error('missing chunk')
    return this.hash.digest()
  }
}

/** Identity fields are not needed here, so the file id is passed separately. */
export const createTsCore = (fileId: Uint8Array, version: number): IntegrityCore => ({
  Importer: class implements ImporterLike {
    readonly #absorber: Absorber
    readonly #entries: Uint8Array
    readonly #recorded = new Set<number>()

    constructor(private readonly context: FileContext) {
      this.#absorber = new Absorber(context)
      this.#entries = new Uint8Array(context.chunkCount * ENTRY_LENGTH)
    }

    absorb(index: number, original: Uint8Array): void {
      this.#absorber.add(index, original)
    }

    recordSealed(index: number, codec: number, payloadLength: number, checksum: Uint8Array): void {
      if (this.#recorded.has(index)) throw new Error('duplicate chunk')
      this.#recorded.add(index)
      const offset = index * ENTRY_LENGTH
      this.#entries[offset] = codec
      new DataView(this.#entries.buffer).setUint32(offset + 1, payloadLength)
      this.#entries.set(checksum, offset + 5)
    }

    finish(): Uint8Array {
      if (this.#recorded.size !== this.context.chunkCount) throw new Error('missing chunk')
      const out = new Uint8Array(HEADER_LENGTH + this.#entries.length)
      const view = new DataView(out.buffer)
      out.set([0x4f, 0x42, 0x53, 0x4d, 0, 1])
      out.set(fileId, 6)
      view.setUint32(22, version)
      view.setBigUint64(26, BigInt(this.context.originalLength))
      view.setUint32(34, this.context.chunkSize)
      view.setUint32(38, this.context.chunkCount)
      out[42] = 1
      out.set(this.#absorber.finish(), 43)
      out.set(this.#entries, HEADER_LENGTH)
      return out
    }

    free(): void {}
  },

  ExportVerifier: class implements VerifierLike {
    readonly #absorber: Absorber
    readonly #expected: Uint8Array

    constructor(manifest: Manifest) {
      this.#absorber = new Absorber(manifest.context)
      this.#expected = manifest.digest
    }

    absorb(index: number, original: Uint8Array): void {
      this.#absorber.add(index, original)
    }

    finish(): Uint8Array {
      const digest = this.#absorber.finish()
      if (digest.some((byte, at) => byte !== this.#expected[at])) throw new Error('digest mismatch')
      return digest
    }

    free(): void {}
  },
})
