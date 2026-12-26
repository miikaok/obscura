-- Deleted files whose objects still have to be checked for once more. An upload
-- that was under way during the deletion can store its object afterwards.
CREATE TABLE purges (
  prefix TEXT PRIMARY KEY,
  not_before INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

-- Wrong PINs before the last correct one, so that the owner hears about them.
ALTER TABLE enrollments ADD COLUMN failures_before INTEGER NOT NULL DEFAULT 0;
