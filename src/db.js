import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS namespaces (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  ns           TEXT NOT NULL UNIQUE,
  kind         TEXT NOT NULL CHECK (kind IN ('shared','branch')),
  owner        TEXT,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS layers (
  name         TEXT PRIMARY KEY,
  trust        TEXT NOT NULL CHECK (trust IN ('shared','branch')),
  description  TEXT
);

-- A build is one client-side pipeline run. It may cancel while a publish is
-- in flight; cancellation is recorded here and honoured at seal time.
CREATE TABLE IF NOT EXISTS builds (
  build_id     TEXT PRIMARY KEY,
  branch       TEXT NOT NULL,
  principal    TEXT,
  role         TEXT,
  started_at   INTEGER NOT NULL,
  cancelled_at INTEGER,
  cancel_reason TEXT
);

-- Every publish attempt, including rejected/abandoned ones. Rejected and
-- abandoned attempts are as important to the audit trail as accepted ones.
-- Rows are insert-only for entries; an attempt never mutates a published entry.
CREATE TABLE IF NOT EXISTS publish_attempts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id   TEXT NOT NULL UNIQUE,
  build_id     TEXT NOT NULL,
  layer        TEXT NOT NULL,
  cache_key    TEXT NOT NULL,
  namespace    TEXT NOT NULL,
  branch       TEXT NOT NULL,
  commit_sha   TEXT NOT NULL,
  ref          TEXT,
  toolchain    TEXT NOT NULL,
  inputs       TEXT NOT NULL,
  manifest     TEXT NOT NULL,        -- JSON [{name,digest,size}], locked at begin
  principal    TEXT,
  role         TEXT,
  reason       TEXT,
  state        TEXT NOT NULL,        -- open | committed | abandoned
  reject_code  TEXT,
  reject_detail TEXT,
  created_at   INTEGER NOT NULL,
  deadline_at  INTEGER NOT NULL,
  sealed_at    INTEGER,
  committed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_attempt_build ON publish_attempts (build_id);
CREATE INDEX IF NOT EXISTS idx_attempt_open ON publish_attempts (state, deadline_at);

-- One row per file that has been fully received and verified for an attempt.
-- A separate table (rather than a JSON column on the attempt) keeps concurrent
-- uploads of the same attempt from racing on a read-modify-write.
CREATE TABLE IF NOT EXISTS attempt_files (
  attempt_id   TEXT NOT NULL,
  name         TEXT NOT NULL,
  digest       TEXT NOT NULL,
  size         INTEGER NOT NULL,
  uploaded_at  INTEGER NOT NULL,
  PRIMARY KEY (attempt_id, name)
);

CREATE TABLE IF NOT EXISTS entries (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  layer        TEXT NOT NULL,
  cache_key    TEXT NOT NULL,
  namespace_id INTEGER NOT NULL REFERENCES namespaces(id),
  commit_sha   TEXT NOT NULL,
  ref          TEXT,
  toolchain    TEXT NOT NULL,
  inputs       TEXT NOT NULL,
  manifest     TEXT NOT NULL,        -- JSON [{name,digest,size}], sorted
  digest       TEXT NOT NULL,        -- sha256 over the canonical manifest
  size         INTEGER NOT NULL,     -- sum of member sizes
  media        TEXT,
  attempt_id   TEXT NOT NULL,
  principal    TEXT,
  role         TEXT,
  branch       TEXT,
  reason       TEXT,
  created_at   INTEGER NOT NULL,
  verified_at  INTEGER,
  quarantined_at INTEGER,
  quarantine_reason TEXT,
  UNIQUE (layer, cache_key, namespace_id)
);
CREATE INDEX IF NOT EXISTS idx_entries_key ON entries (layer, cache_key);

CREATE TABLE IF NOT EXISTS hits (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  build_id     TEXT NOT NULL,
  branch       TEXT NOT NULL,
  entry_id     INTEGER NOT NULL REFERENCES entries(id),
  namespace    TEXT NOT NULL,
  layer        TEXT NOT NULL,
  cache_key    TEXT NOT NULL,
  commit_sha   TEXT NOT NULL,
  principal    TEXT,
  role         TEXT,
  bytes_saved  INTEGER,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hits_build ON hits (build_id);
CREATE INDEX IF NOT EXISTS idx_hits_entry ON hits (entry_id);

CREATE TABLE IF NOT EXISTS misses (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  build_id     TEXT NOT NULL,
  branch       TEXT NOT NULL,
  layer        TEXT NOT NULL,
  cache_key    TEXT NOT NULL,
  commit_sha   TEXT NOT NULL,
  considered   TEXT,                 -- JSON: candidate namespaces and why each was skipped
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_misses_build ON misses (build_id);

CREATE TABLE IF NOT EXISTS verification_failures (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id     INTEGER NOT NULL,
  build_id     TEXT,
  namespace    TEXT NOT NULL,
  cache_key    TEXT NOT NULL,
  reason       TEXT NOT NULL,
  detail       TEXT,
  created_at   INTEGER NOT NULL
);
`;

export function openDatabase(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);
  return db;
}

/** Run a write transaction, rolling back on any thrown error. */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    throw err;
  }
}

export const now = () => Date.now();
