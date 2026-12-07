/* Migration 0008. A subject can be a product, such as an app you build or sell. SQLite cannot change a CHECK in place, so the table
   is copied aside, made again with the new list of kinds and filled back. Nothing else changes: same columns, same rows, same index.
   No table points at subjects, so dropping it touches nothing else. */

CREATE TABLE subjects_0008 AS SELECT * FROM subjects;
DROP TABLE subjects;
CREATE TABLE IF NOT EXISTS subjects (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('person','pet','asset','product','project','area','topic')),
  status TEXT NOT NULL CHECK (status IN ('proposed','active','stale','retired')),
  scope TEXT NOT NULL DEFAULT 'shared' CHECK (scope IN ('shared','private')),
  fields TEXT NOT NULL DEFAULT '{}',
  aliases TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, member_hash TEXT NOT NULL DEFAULT '', built_at INTEGER, stale_reason TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (id) REFERENCES memories (id) ON DELETE CASCADE
);
INSERT INTO subjects (id, slug, kind, status, scope, fields, aliases, created_at, updated_at, member_hash, built_at, stale_reason)
  SELECT id, slug, kind, status, scope, fields, aliases, created_at, updated_at, member_hash, built_at, stale_reason FROM subjects_0008;
DROP TABLE subjects_0008;
CREATE INDEX IF NOT EXISTS idx_subjects_kind ON subjects (kind, status);
