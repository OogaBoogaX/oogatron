-- Keep OBL's working table and its rollback path intact. Identifiers for
-- deferred reads are private, never in /health's sync_state cursors.
CREATE TABLE project_forks (
  repo TEXT NOT NULL,
  github_id INTEGER NOT NULL,
  fork_id TEXT,
  pushed_at TEXT,
  checked_at TEXT NOT NULL,
  fingerprints TEXT,
  last_push_at TEXT,
  pending TEXT,
  PRIMARY KEY (repo, github_id)
) WITHOUT ROWID;
