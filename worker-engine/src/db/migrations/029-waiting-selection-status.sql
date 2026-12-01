
UPDATE runs SET status = 'failed', error = 'Invalid status during migration'
  WHERE status NOT IN ('accepted', 'queued', 'running', 'compacting', 'waiting_review', 'waiting_selection', 'completed', 'failed');

ALTER TABLE runs DROP CONSTRAINT IF EXISTS chk_runs_status;
ALTER TABLE runs ADD CONSTRAINT chk_runs_status
  CHECK (status IN ('accepted', 'queued', 'running', 'compacting', 'waiting_review', 'waiting_selection', 'completed', 'failed'));
