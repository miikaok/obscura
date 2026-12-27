export interface AttemptState {
  /** PIN attempts left before this device forgets the vault. */
  remaining: number
  /** Milliseconds until the next attempt is accepted, 0 when it is now. */
  waitMs: number
}

export type ErrorCode =
  | 'pin_incorrect'
  | 'pin_wait'
  /** The last PIN attempt failed, and the enrollment of this device is gone. */
  | 'enrollment_destroyed'
  | 'not_enrolled'
  | 'unwrap_failed'
  | 'passkey_cancelled'
  | 'passkey_unsupported'
  | 'invalid_recovery_phrase'
  | 'recovery_rejected'
  | 'vault_exists'
  /** This device keeps a vault already, or what is left of one. */
  | 'device_in_use'
  /** The storage works, but there is no vault in it. */
  | 'vault_missing'
  /** The storage does not accept the access key, or not for this operation. */
  | 'storage_rejected'
  /** Neither offline nor answered: a wrong address, or a missing CORS rule. */
  | 'storage_unreachable'
  | 'storage_full'
  /** The storage refuses requests signed with a time far from its own. */
  | 'clock_wrong'
  | 'rate_limited'
  | 'checksum_mismatch'
  /** Parts that were sent are not all there. */
  | 'incomplete'
  /** The storage had a problem of its own. */
  | 'internal'
  | 'not_found'
  | 'conflict'
  /** The vault was locked while the operation ran. */
  | 'locked'
  | 'cancelled'
  | 'offline'
  | 'source_changed'
  | 'source_unreadable'
  | 'file_too_large'
  /** No room for the encrypted copy that an import starts with. */
  | 'device_full'
  /** The browser lost or damaged an encrypted copy before it was uploaded. */
  | 'local_copy_damaged'
  /** Not a backup, or damaged at its very beginning. */
  | 'backup_invalid'
  /** A backup of some other vault. */
  | 'backup_foreign'
  /** Data from the storage failed authentication or an integrity check. */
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

export const isCode = (error: unknown, ...codes: ErrorCode[]): boolean =>
  error instanceof ObscuraError && codes.includes(error.code)

export function asObscuraError(error: unknown, fallback: ErrorCode = 'unexpected'): ObscuraError {
  if (error instanceof ObscuraError) return error
  if (error instanceof DOMException && error.name === 'AbortError') {
    return new ObscuraError('cancelled')
  }
  return new ObscuraError(fallback, undefined, error instanceof Error ? error.name : undefined)
}
