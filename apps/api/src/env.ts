export interface Env {
  DB: D1Database
  VAULT: R2Bucket
  ENROLL_LIMIT: RateLimit
  /** Secret. Without it nobody can create a vault on this deployment. */
  SETUP_CODE: string
  /** After this many vaults the setup code stops working. */
  MAX_VAULTS: string
  /** Total bytes this deployment may hold, across all vaults. */
  STORAGE_CAP_BYTES: string
}
