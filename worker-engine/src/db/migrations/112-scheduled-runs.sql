
CREATE TABLE IF NOT EXISTS scheduled_runs (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id           UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  project_id        UUID REFERENCES projects(id) ON DELETE CASCADE,
  created_by        UUID REFERENCES users(id) ON DELETE CASCADE,
  title             TEXT NOT NULL CHECK (title <> ''),
  prompt            TEXT NOT NULL CHECK (prompt <> ''),
  provider          TEXT NOT NULL DEFAULT 'claude' CHECK (provider IN ('claude', 'codex')),
  model             TEXT NOT NULL DEFAULT 'claude-opus-4-8[1m]',
  reasoning_effort  TEXT NOT NULL DEFAULT 'high'
                    CHECK (reasoning_effort IN ('low', 'medium', 'high', 'xhigh')),
  recurrence        JSONB NOT NULL,
  timezone          TEXT NOT NULL DEFAULT 'UTC',
  next_run_at       TIMESTAMPTZ,
  last_run_at       TIMESTAMPTZ,
  status            TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'paused', 'completed', 'archived')),
  task_id           UUID REFERENCES tasks(id) ON DELETE SET NULL,
  max_runs          INTEGER CHECK (max_runs IS NULL OR max_runs > 0),
  run_count         INTEGER NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE scheduled_runs ADD COLUMN IF NOT EXISTS model TEXT;
ALTER TABLE scheduled_runs ADD COLUMN IF NOT EXISTS reasoning_effort TEXT;
UPDATE scheduled_runs
   SET model = 'claude-opus-4-8[1m]'
 WHERE model IS NULL;
UPDATE scheduled_runs
   SET reasoning_effort = 'high'
 WHERE reasoning_effort IS NULL;
ALTER TABLE scheduled_runs
  ALTER COLUMN model SET DEFAULT 'claude-opus-4-8[1m]',
  ALTER COLUMN model SET NOT NULL,
  ALTER COLUMN reasoning_effort SET DEFAULT 'high',
  ALTER COLUMN reasoning_effort SET NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'scheduled_runs_reasoning_effort_check'
  ) THEN
    ALTER TABLE scheduled_runs
      ADD CONSTRAINT scheduled_runs_reasoning_effort_check
      CHECK (reasoning_effort IN ('low', 'medium', 'high', 'xhigh'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_scheduled_runs_due ON scheduled_runs(next_run_at)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_scheduled_runs_team ON scheduled_runs(team_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scheduled_runs_project ON scheduled_runs(project_id, created_at DESC)
  WHERE project_id IS NOT NULL;
DROP TRIGGER IF EXISTS trg_scheduled_runs_updated_at ON scheduled_runs;
CREATE TRIGGER trg_scheduled_runs_updated_at BEFORE UPDATE ON scheduled_runs
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE IF NOT EXISTS scheduled_run_executions (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scheduled_run_id   UUID NOT NULL REFERENCES scheduled_runs(id) ON DELETE CASCADE,
  scheduled_for      TIMESTAMPTZ NOT NULL,
  task_id            UUID REFERENCES tasks(id) ON DELETE SET NULL,
  message_id         UUID REFERENCES agent_messages(id) ON DELETE SET NULL,
  agent_session_id   UUID REFERENCES agent_sessions(id) ON DELETE SET NULL,
  run_id             UUID REFERENCES runs(id) ON DELETE SET NULL,
  status             TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'enqueued', 'running', 'succeeded', 'failed', 'skipped')),
  started_at         TIMESTAMPTZ,
  finished_at        TIMESTAMPTZ,
  error              TEXT,
  model              TEXT NOT NULL DEFAULT 'claude-opus-4-8[1m]',
  reasoning_effort   TEXT NOT NULL DEFAULT 'high'
                     CHECK (reasoning_effort IN ('low', 'medium', 'high', 'xhigh')),
  cost_usd           NUMERIC(10, 6) NOT NULL DEFAULT 0,
  input_tokens       INTEGER NOT NULL DEFAULT 0,
  output_tokens      INTEGER NOT NULL DEFAULT 0,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (scheduled_run_id, scheduled_for)
);
ALTER TABLE scheduled_run_executions ADD COLUMN IF NOT EXISTS model TEXT;
ALTER TABLE scheduled_run_executions ADD COLUMN IF NOT EXISTS reasoning_effort TEXT;
UPDATE scheduled_run_executions
   SET model = 'claude-opus-4-8[1m]'
 WHERE model IS NULL;
UPDATE scheduled_run_executions
   SET reasoning_effort = 'high'
 WHERE reasoning_effort IS NULL;
ALTER TABLE scheduled_run_executions
  ALTER COLUMN model SET DEFAULT 'claude-opus-4-8[1m]',
  ALTER COLUMN model SET NOT NULL,
  ALTER COLUMN reasoning_effort SET DEFAULT 'high',
  ALTER COLUMN reasoning_effort SET NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'scheduled_run_executions_reasoning_effort_check'
  ) THEN
    ALTER TABLE scheduled_run_executions
      ADD CONSTRAINT scheduled_run_executions_reasoning_effort_check
      CHECK (reasoning_effort IN ('low', 'medium', 'high', 'xhigh'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_scheduled_run_executions_schedule
  ON scheduled_run_executions(scheduled_run_id, scheduled_for DESC);
