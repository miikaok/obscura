// Message shapes between the page and the vault worker.
import type { EngineEvent, VaultEngine } from './engine'
import type { ErrorCode } from './errors'
import type { AttemptState } from './protocol'

/** Operations the page may call. Nothing here can return key material. */
export type EngineOperation = {
  [K in keyof VaultEngine]: VaultEngine[K] extends (...args: never[]) => unknown ? K : never
}[keyof VaultEngine]

export type WorkerOperation = EngineOperation | 'hashFile' | 'benchmark'

export type ToWorker =
  | { type: 'call'; id: number; operation: WorkerOperation; args: unknown[] }
  | { type: 'cancel'; id: number }
  | { type: 'stream'; token: string; range: string | null }

export interface SerializedError {
  code: ErrorCode
  attempts?: AttemptState | undefined
  detail?: string | undefined
}

export type FromWorker =
  | { type: 'result'; id: number; value: unknown }
  | { type: 'failure'; id: number; error: SerializedError }
  | { type: 'progress'; id: number; bytes: number }
  | { type: 'event'; event: EngineEvent }

/** Stands in for an AbortSignal, which cannot be cloned. */
export const SIGNAL = '__signal'
/** Stands in for a progress callback. */
export const PROGRESS = '__progress'
