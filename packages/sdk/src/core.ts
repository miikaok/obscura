// The only module that touches the generated WASM bindings.
import * as wasm from '../wasm/obscura_wasm.js'
import { ObscuraError } from './errors'

export { FileContext, FileHasher, ItemRecord, Kind, Manifest } from '../wasm/obscura_wasm.js'
export const core = wasm

let ready: Promise<unknown> | undefined

/** Compiles the core once per thread. */
export function loadCore(): Promise<unknown> {
  ready ??= wasm.default().catch(() => {
    ready = undefined
    throw new ObscuraError('offline', undefined, 'core')
  })
  return ready
}

/** The parts of the core the transfer pipeline uses. Benchmarks swap them. */
export interface IntegrityCore {
  Importer: new (context: wasm.FileContext) => ImporterLike
  ExportVerifier: new (manifest: wasm.Manifest) => VerifierLike
}
export interface ImporterLike {
  absorb(index: number, original: Uint8Array): void
  recordSealed(index: number, codec: number, payloadLength: number, checksum: Uint8Array): void
  finish(): Uint8Array
  free(): void
}
export interface VerifierLike {
  absorb(index: number, original: Uint8Array): void
  finish(): Uint8Array
  free(): void
}
