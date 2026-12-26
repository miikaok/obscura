// The PIN limit of this device. It slows down someone who holds the unlocked
// phone. It cannot bind someone who copies the browser's storage and puts it
// back: docs/pin-limit.md says what protects against that.
import type { AttemptState } from './errors'

/** Wrong PINs in a row before this device forgets the vault. */
export const MAX_PIN_FAILURES = 10
const MINUTE = 60_000
/** Minutes to wait after the nth wrong PIN in a row. Unlisted means none. */
const WAIT_MINUTES: Record<number, number> = { 5: 1, 6: 5, 7: 15, 8: 60, 9: 240 }

export interface Attempts {
  failures: number
  /** Time of the last attempt that counted. */
  lastMs: number
}

const waitAfter = (failures: number) => (WAIT_MINUTES[failures] ?? 0) * MINUTE

export function attemptState({ failures, lastMs }: Attempts, now: number): AttemptState {
  const wait = waitAfter(failures)
  // A clock that was set back must not make the wait longer than it is.
  const left = Math.min(wait, lastMs + wait - now)
  return { remaining: Math.max(0, MAX_PIN_FAILURES - failures), waitMs: Math.max(0, left) }
}

export type Admission =
  { admitted: true; attempts: Attempts } | { admitted: false; attempts: Attempts }

/**
 * Counts an attempt as failed before the PIN is checked, so that ending the app
 * at the right moment does not make it free. A success resets the count.
 */
export function admit(before: Attempts | undefined, now: number): Admission {
  const attempts = before ?? { failures: 0, lastMs: 0 }
  const { remaining, waitMs } = attemptState(attempts, now)
  if (remaining === 0 || waitMs > 0) return { admitted: false, attempts }
  return { admitted: true, attempts: { failures: attempts.failures + 1, lastMs: now } }
}
