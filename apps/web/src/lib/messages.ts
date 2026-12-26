import { type ErrorCode, ObscuraError } from '@obscura/sdk'

/** Says what happened and what to do next. Codes missing here get the generic text. */
const messages: Partial<Record<ErrorCode, string>> = {
  locked: 'The vault locked before this finished.',
  offline: 'No connection. Check your network, then try again.',
  internal: 'The server had a problem. Try again in a moment.',
  rate_limited: 'Too many attempts. Wait a minute, then try again.',
  setup_code_rejected: 'That setup code is not right. Check it and try again.',
  vault_exists: 'This server already has its vault. Go back and use the recovery phrase.',
  recovery_rejected: 'No vault matches this recovery phrase.',
  invalid_recovery_phrase:
    'This is not a valid recovery phrase. Check the spelling and order of all 24 words.',
  ceremony_expired: 'This took too long and expired. Start again.',
  passkey_cancelled: 'The passkey prompt was closed. Try again.',
  passkey_rejected: 'The passkey was not accepted. Try again.',
  passkey_unsupported:
    'This browser cannot protect the vault with a passkey. Obscura needs iOS 18.4 or later, with a device passcode and iCloud Keychain turned on.',
  unwrap_failed: 'This device can no longer open the vault. Use your recovery phrase.',
  unknown_enrollment: 'This device was removed from the vault. Use your recovery phrase.',
  enrollment_destroyed:
    'Too many wrong PINs. This device can no longer open the vault. Use your recovery phrase.',
  integrity:
    'The stored data failed its integrity check. It is damaged or was altered, so it was not opened.',
  source_changed: 'The file changed while it was read. Choose it again.',
  source_unreadable: 'The file could not be read. Choose it again.',
  file_too_large: 'This file is too large for the vault.',
  storage_full: 'The vault is full. Delete something, then try again.',
  device_full:
    'This device has too little free space. An import first needs room for an encrypted copy. Free some up, then try again.',
  local_copy_damaged:
    'The encrypted copy on this device is damaged. Delete this item and import the original again.',
  not_found: 'This item is no longer in the vault.',
  conflict: 'The vault changed at the same time. Try again.',
}

export function messageFor(error: unknown): string {
  const code = error instanceof ObscuraError ? error.code : undefined
  return (code && messages[code]) ?? 'Something went wrong. Try again.'
}

export const codeOf = (error: unknown): ErrorCode | undefined =>
  error instanceof ObscuraError ? error.code : undefined
