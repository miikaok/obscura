-- Everything here is either random, a one-way verifier or ciphertext. A copy of
-- this database, even together with the object store, does not open a vault.

CREATE TABLE vaults (
  id TEXT PRIMARY KEY,
  created_day INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  recovery_id TEXT NOT NULL UNIQUE,
  recovery_verifier TEXT NOT NULL,
  recovery_key TEXT NOT NULL
) STRICT;

CREATE TABLE enrollments (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE,
  credential_key TEXT NOT NULL,
  credential_counter INTEGER NOT NULL,
  credential_syncable INTEGER NOT NULL,
  pin_verifier TEXT NOT NULL,
  -- Released only after a correct PIN. Set to NULL for good after too many failures.
  share TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0,
  created_day INTEGER NOT NULL
) STRICT;
CREATE INDEX enrollments_vault ON enrollments (vault_id);

-- Single-use WebAuthn challenges.
CREATE TABLE ceremonies (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('create', 'recover', 'session')),
  challenge TEXT NOT NULL,
  subject TEXT,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  enrollment_id TEXT NOT NULL REFERENCES enrollments (id) ON DELETE CASCADE,
  -- 1: passkey verified. 2: PIN verified as well.
  stage INTEGER NOT NULL CHECK (stage IN (1, 2)),
  seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE records (
  vault_id TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  body TEXT,
  PRIMARY KEY (vault_id, id)
) STRICT, WITHOUT ROWID;
CREATE INDEX records_seq ON records (vault_id, seq);

CREATE TABLE files (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
  record_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'published')),
  chunk_count INTEGER NOT NULL,
  part_bytes INTEGER NOT NULL,
  reserved_bytes INTEGER NOT NULL,
  pending_record TEXT,
  created_day INTEGER NOT NULL
) STRICT;
CREATE INDEX files_vault ON files (vault_id, state);

-- One row. The CHECK makes any batch that would exceed the cap roll back.
CREATE TABLE usage (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bytes INTEGER NOT NULL,
  cap INTEGER NOT NULL,
  CHECK (bytes >= 0 AND bytes <= cap)
) STRICT;
INSERT INTO usage (id, bytes, cap) VALUES (1, 0, 0);
