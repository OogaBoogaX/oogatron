-- entropylab-preview holds EntropyLab's preview builds, pushed there by a bot,
-- and is no project of its own: EXCLUDED_REPOS stops tracking it, and what it
-- already holds moves to entropylab. Drop only a commit entropylab has too;
-- the rollup triggers (0012, 0013) move each event's counts with it.
DELETE FROM activity_events
WHERE repo = 'entropylab-preview' AND external_id IN (
  SELECT external_id FROM activity_events WHERE repo = 'entropylab');
UPDATE activity_events SET repo = 'entropylab' WHERE repo = 'entropylab-preview';

DELETE FROM sync_state WHERE repo = 'entropylab-preview';
-- Discovery would do this within the hour; until then nothing syncs it.
UPDATE repos SET is_active = 0 WHERE name = 'entropylab-preview';

-- Migrations precede the Worker's deployment: a run already walking the repo
-- must not store it again. It fails once, and the next run has no such repo.
CREATE TRIGGER reject_preview_events
BEFORE INSERT ON activity_events
WHEN NEW.repo = 'entropylab-preview'
BEGIN
  SELECT RAISE(ABORT, 'untracked repository: entropylab-preview');
END;
