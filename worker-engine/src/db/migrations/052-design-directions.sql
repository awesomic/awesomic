
ALTER TABLE runs DROP CONSTRAINT IF EXISTS chk_runs_status;
ALTER TABLE runs ADD CONSTRAINT chk_runs_status CHECK (
  status IN (
    'accepted', 'queued', 'running', 'compacting',
    'waiting_review', 'waiting_selection', 'awaiting_direction',
    'completed', 'failed'
  )
);

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_status_check;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS chk_tasks_status;
ALTER TABLE tasks ADD CONSTRAINT chk_tasks_status CHECK (
  status IN (
    'draft', 'running', 'review', 'completed', 'failed',
    'waiting_selection', 'waiting_review', 'awaiting_direction'
  )
);

CREATE TABLE IF NOT EXISTS design_directions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  proposal JSONB NOT NULL,
  edits JSONB NOT NULL DEFAULT '{}'::jsonb,
  approved_at TIMESTAMPTZ,
  approved_by TEXT CHECK (approved_by IN ('user', 'timeout_auto')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS one_direction_per_run ON design_directions(run_id);
