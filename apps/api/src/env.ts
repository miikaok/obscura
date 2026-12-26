export interface Env {
  DB: D1Database
  /** Holds the encrypted objects, unless `STORAGE_URL` names another place. */
  VAULT?: R2Bucket
  /** HTTPS address of a bucket at any S3-compatible provider, and its access. */
  STORAGE_URL?: string
  STORAGE_REGION?: string
  STORAGE_ACCESS_KEY_ID?: string
  STORAGE_SECRET_ACCESS_KEY?: string
  ENROLL_LIMIT: RateLimit
  /** Secret. Without it nobody can create a vault on this deployment. */
  SETUP_CODE: string
  /** After this many vaults the setup code stops working. */
  MAX_VAULTS: string
  /** Total bytes this deployment may hold, across all vaults. */
  STORAGE_CAP_BYTES: string
}
