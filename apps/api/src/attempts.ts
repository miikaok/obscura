import type { AttemptState } from '@obscura/sdk/protocol'
import { MAX_PIN_FAILURES } from '@obscura/sdk/protocol'

/** Minutes to wait after the nth consecutive wrong PIN. Unlisted means none. */
const WAIT_MINUTES = { 5: 1, 6: 5, 7: 15, 8: 60, 9: 240 }

/** The same table as an SQL expression over the failure count before this attempt. */
export const WAIT_SQL = `(CASE failures + 1 ${Object.entries(WAIT_MINUTES)
  .map(([failures, minutes]) => `WHEN ${failures} THEN ${minutes * 60_000}`)
  .join(' ')} ELSE 0 END)`

export function attemptState(failures: number, retryAt: number, now = Date.now()): AttemptState {
  return {
    remaining: Math.max(0, MAX_PIN_FAILURES - failures),
    waitMs: Math.max(0, retryAt - now),
  }
}
