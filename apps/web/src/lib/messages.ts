import { type ErrorCode, ObscuraError } from '@obscura/sdk'

/** Says what happened and what to do next. Codes missing here get the generic text. */
const messages: Partial<Record<ErrorCode, string>> = {
  locked: 'The vault locked before this finished.',
  offline: 'No connection. Check your network, then try again.',
  internal: 'The storage had a problem. Try again in a moment.',
  rate_limited: 'The storage is busy. Wait a minute, then try again.',
  incomplete: 'The storage did not keep everything it was sent. Try again.',
  storage_rejected:
    'The storage did not accept this key. It has to be allowed to list, read and write in this bucket.',
  storage_unreachable:
    'The storage did not answer. Check your connection. If that is fine, the bucket does not allow this app yet.',
  clock_wrong: 'The clock of this device is wrong. Set it to automatic, then try again.',
  vault_exists: 'This storage already holds a vault. Go back and use its recovery phrase.',
  device_in_use: 'This device already holds another vault. Open or delete that one first.',
  backup_invalid: 'This is not a backup of Obscura, or it is damaged.',
  backup_foreign: 'These files are backups of another vault.',
  vault_missing: 'There is no vault in this storage.',
  recovery_rejected: 'This recovery phrase belongs to another vault.',
  invalid_recovery_phrase:
    'This is not a valid recovery phrase. Check the spelling and order of all 24 words.',
  passkey_cancelled: 'The passkey prompt was closed. Try again.',
  passkey_unsupported:
    'This browser cannot protect the vault with a passkey. Obscura needs iOS 18.4 or later, with a device passcode and iCloud Keychain turned on.',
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
    'The encrypted copy on this device is damaged. Delete this item, then import the original again or restore it from a backup.',
  not_enrolled: 'This device is not set up for a vault. Use your recovery phrase.',
  not_found: 'This item is no longer in the vault.',
  conflict: 'The vault changed at the same time. Try again.',
}

export function messageFor(error: unknown): string {
  const code = error instanceof ObscuraError ? error.code : undefined
  return (code && messages[code]) ?? 'Something went wrong. Try again.'
}

export const codeOf = (error: unknown): ErrorCode | undefined =>
  error instanceof ObscuraError ? error.code : undefined
