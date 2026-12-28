-- One scan position and latest qualifying time per known human. Separate
-- from events and rollups, and from sync_state's publicly visible cursors.
CREATE TABLE obl_fork_activity (
  github_id INTEGER PRIMARY KEY,
  fork_id TEXT NOT NULL,
  pushed_at TEXT NOT NULL,
  refs_after TEXT,
  checked_at TEXT NOT NULL,
  last_commit_at TEXT
);
