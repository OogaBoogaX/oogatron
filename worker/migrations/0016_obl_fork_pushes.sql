-- Keep the old reading available through the rollout. NULL fingerprints
-- makes each existing fork eligible for one read of its push history.
ALTER TABLE obl_fork_activity ADD COLUMN last_push_at TEXT;
ALTER TABLE obl_fork_activity ADD COLUMN fingerprints TEXT;
