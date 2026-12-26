// Runs the real chunk pipeline twice, once with the Rust core and once with the
// TypeScript one, on random data and throwaway keys. No network, no vault data.
import { argon2id } from '@noble/hashes/argon2.js'
import { type Bytes, randomBytes } from '../bytes'
import { core, FileContext, type IntegrityCore, Manifest } from '../core'
import { deriveFileKeys, importSecret } from '../keys'
import { exportChunks, openChunk, type SealedChunk, sealChunk } from '../pipeline'
import type { KdfParams } from '../store'
import { createTsCore } from './ts-core'

const MIB = 1024 * 1024
const VERSION = 1
const KDF: KdfParams = { memoryKib: 64 * 1024, passes: 3, lanes: 1 }

export type CoreName = 'rust' | 'typescript'

export interface BenchmarkOptions {
  sizeMiB?: number
  chunkMiB?: number[]
  rounds?: number
}

export interface BenchmarkRow {
  core: CoreName
  chunkMiB: number
  /** Medians over all rounds, in megabytes per second. */
  importRate: number
  exportRate: number
  /** Share of import time spent hashing in the core, copies included. */
  coreShare: number
}

export interface BenchmarkReport {
  sizeMiB: number
  rounds: number
  rows: BenchmarkRow[]
  /** Milliseconds for one PIN, worker start included for Rust. */
  kdf: Record<CoreName, number>
}

type StretchPin = (pin: Bytes, salt: Bytes, params: KdfParams) => Promise<Bytes>

export async function runBenchmark(
  stretchPin: StretchPin,
  { sizeMiB = 64, chunkMiB = [1, 4, 8], rounds = 3 }: BenchmarkOptions = {},
  signal?: AbortSignal,
): Promise<BenchmarkReport> {
  const file = randomFile(sizeMiB * MIB)
  const rows: BenchmarkRow[] = []
  // One unmeasured pass lets the engine compile both cores first.
  await measure('rust', file, 4 * MIB)
  await measure('typescript', file, 4 * MIB)

  for (const size of chunkMiB) {
    const samples: Record<CoreName, Sample[]> = { rust: [], typescript: [] }
    for (let round = 0; round < rounds; round++) {
      // Alternate the order, so that heat and caches do not favor one side.
      const order: CoreName[] = round % 2 ? ['typescript', 'rust'] : ['rust', 'typescript']
      for (const name of order) {
        signal?.throwIfAborted()
        samples[name].push(await measure(name, file, size * MIB))
      }
    }
    for (const name of ['rust', 'typescript'] as const) {
      const rate = (pick: (sample: Sample) => number) =>
        file.size / 1000 / median(samples[name].map(pick))
      rows.push({
        core: name,
        chunkMiB: size,
        importRate: rate((sample) => sample.importMs),
        exportRate: rate((sample) => sample.exportMs),
        coreShare: median(samples[name].map((sample) => sample.coreMs / sample.importMs)),
      })
    }
  }
  signal?.throwIfAborted()
  return { sizeMiB, rounds, rows, kdf: await measureKdf(stretchPin) }
}

interface Sample {
  importMs: number
  exportMs: number
  coreMs: number
}

async function measure(name: CoreName, file: Blob, chunkSize: number): Promise<Sample> {
  const fileId = randomBytes(16)
  const context = new FileContext(fileId, VERSION, file.size, chunkSize)
  const keys = await deriveFileKeys(await importSecret(randomBytes(32)), context)
  const integrity: IntegrityCore = name === 'rust' ? core : createTsCore(fileId, VERSION)

  const importer = new integrity.Importer(context)
  let coreMs = 0
  const timed = {
    ...importer,
    absorb(index: number, original: Uint8Array) {
      const before = performance.now()
      importer.absorb(index, original)
      coreMs += performance.now() - before
    },
    recordSealed: importer.recordSealed.bind(importer),
    finish: importer.finish.bind(importer),
    free: importer.free.bind(importer),
  }
  const sealed: SealedChunk[] = []
  const importStart = performance.now()
  for (let index = 0; index < context.chunkCount; index++) {
    sealed.push(await sealChunk(file, context, keys, timed, index))
  }
  const manifest = new Manifest(timed.finish(), fileId, VERSION)
  const importMs = performance.now() - importStart

  const verifier = new integrity.ExportVerifier(manifest)
  const exportStart = performance.now()
  const chunks = exportChunks(manifest, verifier, (index) => {
    const { object } = sealed[index] as SealedChunk
    return openChunk(manifest, context, keys, index, object)
  })
  while (!(await chunks.next()).done);
  return { importMs, exportMs: performance.now() - exportStart, coreMs }
}

async function measureKdf(stretchPin: StretchPin): Promise<Record<CoreName, number>> {
  const pin = () => new TextEncoder().encode('000000')
  const salt = randomBytes(32)
  const rustStart = performance.now()
  const expected = await stretchPin(pin(), salt, KDF)
  const rust = performance.now() - rustStart
  const start = performance.now()
  const { memoryKib: m, passes: t, lanes: p } = KDF
  const actual = argon2id(pin(), salt, { m, t, p, dkLen: 32 })
  const typescript = performance.now() - start
  if (actual.some((byte, at) => byte !== expected[at])) throw new Error('KDF results differ')
  return { rust, typescript }
}

function randomFile(size: number): Blob {
  const parts: Bytes[] = []
  for (let offset = 0; offset < size; offset += MIB) {
    const part = new Uint8Array(MIB)
    for (let at = 0; at < MIB; at += 65_536) crypto.getRandomValues(part.subarray(at, at + 65_536))
    parts.push(part)
  }
  return new Blob(parts, { type: 'video/mp4' })
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN
}
