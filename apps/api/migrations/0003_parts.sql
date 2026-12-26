-- The parts of files that are being uploaded. A part is claimed with its
-- checksum before it is stored, so a name can never get two contents, whatever
-- the object store supports. The rows go when the file is published.
CREATE TABLE parts (
  file_id TEXT NOT NULL REFERENCES files (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  size INTEGER NOT NULL,
  stored INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (file_id, name)
) STRICT, WITHOUT ROWID;

-- Every upload gets a random folder in the object store, also when a file is
-- uploaded again. Removing what an earlier attempt left can then never touch a
-- later one.
ALTER TABLE files ADD COLUMN folder TEXT NOT NULL DEFAULT '';
UPDATE files SET folder = id;

-- Deletions from before there were proofs of deletion.
DELETE FROM records WHERE body IS NULL;

-- Where the encrypted objects of this deployment are. Only scripts/deploy.mjs
-- uses it, to refuse a change that would leave the files behind.
CREATE TABLE storage (
  id INTEGER PRIMARY KEY CHECK (id = 0),
  address TEXT NOT NULL
) STRICT;
