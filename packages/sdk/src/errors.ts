import type { ApiErrorCode, AttemptState } from './protocol'

export type ErrorCode =
  | ApiErrorCode
  /** The vault was locked while the operation ran. */
  | 'locked'
  | 'cancelled'
  | 'offline'
  | 'not_enrolled'
  | 'passkey_cancelled'
  | 'passkey_unsupported'
  | 'invalid_recovery_phrase'
  | 'source_changed'
  | 'source_unreadable'
  | 'file_too_large'
  | 'unwrap_failed'
  /** No room for the encrypted copy that an import starts with. */
  | 'device_full'
  /** The browser lost or damaged an encrypted copy before it was uploaded. */
  | 'local_copy_damaged'
  /** Data from the server failed authentication or an integrity check. */
  | 'integrity'
  | 'unexpected'

export class ObscuraError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly attempts?: AttemptState,
    /** Rust error code or similar. Never contains user content. */
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'ObscuraError'
    // Engines keep the frames of a captured stack alive, with everything their
    // variables refer to. An error can outlive the lock, so it must not.
    this.stack = `${this.name}: ${this.message}`
  }
}

export function asObscuraError(error: unknown, fallback: ErrorCode = 'unexpected'): ObscuraError {
  if (error instanceof ObscuraError) return error
  if (error instanceof DOMException && error.name === 'AbortError') {
    return new ObscuraError('cancelled')
  }
  return new ObscuraError(fallback, undefined, error instanceof Error ? error.name : undefined)
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: ObscuraError }
