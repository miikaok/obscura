// Wire types shared by the client and the API. Binary values are base64url.

export type Base64Url = string

export interface AttemptState {
  /** PIN attempts left before this enrollment is destroyed. */
  remaining: number
  /** Milliseconds until the next attempt is accepted, 0 when it is now. */
  waitMs: number
}

export interface RegistrationPayload {
  id: Base64Url
  clientDataJSON: Base64Url
  attestationObject: Base64Url
}

export interface AssertionPayload {
  id: Base64Url
  clientDataJSON: Base64Url
  authenticatorData: Base64Url
  signature: Base64Url
}

export type EnrollBeginRequest =
  | { kind: 'create'; setupCode: string }
  | { kind: 'recover'; recoveryId: Base64Url; recoveryProof: Base64Url }

export interface EnrollBeginResponse {
  ceremonyId: string
  challenge: Base64Url
  /** Present when recovering. */
  vault?: { id: Base64Url; recoveryKey: Base64Url }
}

export interface EnrollFinishRequest {
  ceremonyId: string
  registration: RegistrationPayload
  enrollment: { id: Base64Url; pinVerifier: Base64Url; share: Base64Url }
  /** Present when creating a vault. */
  vault?: {
    id: Base64Url
    recoveryId: Base64Url
    recoveryVerifier: Base64Url
    recoveryKey: Base64Url
  }
  /** Recovery only: remove every other enrolled device. */
  revokeOthers?: boolean
}

export interface SessionResponse {
  token: string
  /** Whether the authenticator says this passkey may sync to other devices. */
  credentialSyncable: boolean
  attempts: AttemptState
}

export interface CeremonyResponse {
  ceremonyId: string
  challenge: Base64Url
}

export interface UnlockResponse {
  share: Base64Url
  /** Wrong PINs since the unlock before this one. */
  failuresBefore: number
}

export interface VaultResponse {
  usedBytes: number
  capBytes: number
  enrollments: number
  credentialSyncable: boolean
}

export interface RecordEntry {
  id: Base64Url
  revision: number
  seq: number
  /** Revision 1 describes the item. Revision 2 is empty: proof of a deletion. */
  body: Base64Url
}

export interface RecordsResponse {
  records: RecordEntry[]
  /** Pass as `after` to continue; null when complete. */
  next: number | null
}

export interface CreateUploadRequest {
  id: Base64Url
  recordId: Base64Url
  chunkCount: number
  /** Size of the largest encrypted chunk. */
  partBytes: number
  /** Encrypted record, so an unfinished import can be recognized later. */
  record: Base64Url
}

export interface PendingUpload {
  id: Base64Url
  recordId: Base64Url
  chunkCount: number
  record: Base64Url
}

/** A chunk by its index, or one of the two other objects of a file. */
export type PartName = number | 'manifest' | 'thumbnail'

export interface ConfirmedPartsResponse {
  /** `[part name, SHA-256 of the stored object]` pairs. */
  parts: [string, Base64Url][]
  /** Pass as `after` to continue; null when complete. */
  next: string | null
}

export interface PublishRequest {
  record: Base64Url
}

export interface DeleteRequest {
  /** The empty record that proves the deletion to every device. */
  record: Base64Url
}

export type ApiErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'pin_required'
  | 'pin_incorrect'
  | 'pin_wait'
  | 'enrollment_destroyed'
  | 'unknown_enrollment'
  | 'setup_code_rejected'
  | 'vault_exists'
  | 'recovery_rejected'
  | 'ceremony_expired'
  | 'passkey_rejected'
  | 'not_found'
  | 'conflict'
  | 'checksum_mismatch'
  | 'incomplete'
  | 'too_large'
  | 'storage_full'
  | 'rate_limited'
  | 'internal'

export interface ApiErrorBody {
  error: ApiErrorCode
  attempts?: AttemptState
}

export const CHECKSUM_HEADER = 'x-obs-sha256'
export const MAX_CHUNKS = 20_000
export const THUMBNAIL_MAX_BYTES = 256 * 1024
/** Wrong PINs before the server deletes its key share. */
export const MAX_PIN_FAILURES = 10
