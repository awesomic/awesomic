
DROP INDEX IF EXISTS idx_artifacts_step;
DROP TABLE IF EXISTS step_artifacts;

DROP INDEX IF EXISTS idx_runs_idempotency;  -- redundant: UNIQUE on idempotency_key
DROP INDEX IF EXISTS idx_events_run;        -- redundant: UNIQUE on (run_id, seq)

ALTER TABLE runs ADD CONSTRAINT chk_runs_status
  CHECK (status IN ('accepted', 'queued', 'running', 'compacting', 'waiting_review', 'completed', 'failed'));

ALTER TABLE steps ADD CONSTRAINT chk_steps_status
  CHECK (status IN ('pending', 'running', 'completed', 'failed', 'skipped'));

ALTER TABLE agent_sessions ADD CONSTRAINT chk_sessions_status
  CHECK (status IN ('idle', 'running', 'error', 'dead', 'closed'));


ALTER TABLE run_events DROP CONSTRAINT run_events_run_id_fkey;
ALTER TABLE run_events ADD CONSTRAINT run_events_run_id_fkey
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE;

ALTER TABLE agent_sessions DROP CONSTRAINT agent_sessions_run_id_fkey;
ALTER TABLE agent_sessions ADD CONSTRAINT agent_sessions_run_id_fkey
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE;

ALTER TABLE steps DROP CONSTRAINT steps_run_id_fkey;
ALTER TABLE steps ADD CONSTRAINT steps_run_id_fkey
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE;

ALTER TABLE element_comments DROP CONSTRAINT element_comments_run_id_fkey;
ALTER TABLE element_comments ADD CONSTRAINT element_comments_run_id_fkey
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE;

ALTER TABLE comment_tasks DROP CONSTRAINT comment_tasks_comment_id_fkey;
ALTER TABLE comment_tasks ADD CONSTRAINT comment_tasks_comment_id_fkey
  FOREIGN KEY (comment_id) REFERENCES element_comments(id) ON DELETE CASCADE;

ALTER TABLE comment_tasks DROP CONSTRAINT comment_tasks_run_id_fkey;
ALTER TABLE comment_tasks ADD CONSTRAINT comment_tasks_run_id_fkey
  FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE SET NULL;

ALTER TABLE runs DROP CONSTRAINT runs_parent_run_id_fkey;
ALTER TABLE runs ADD CONSTRAINT runs_parent_run_id_fkey
  FOREIGN KEY (parent_run_id) REFERENCES runs(id) ON DELETE SET NULL;


CREATE INDEX IF NOT EXISTS idx_runs_status_active ON runs(status)
  WHERE status NOT IN ('completed', 'failed');

CREATE INDEX IF NOT EXISTS idx_sessions_status_active ON agent_sessions(status)
  WHERE status NOT IN ('dead', 'closed');

CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id)
  WHERE session_id IS NOT NULL;

ALTER TABLE runs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE agent_sessions ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

UPDATE runs SET current_step_id = NULL
  WHERE current_step_id IS NOT NULL
    AND current_step_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

ALTER TABLE runs ALTER COLUMN current_step_id TYPE UUID USING current_step_id::UUID;

ALTER TABLE runs ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE steps ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE agent_sessions ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_runs_updated_at BEFORE UPDATE ON runs
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER trg_steps_updated_at BEFORE UPDATE ON steps
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER trg_sessions_updated_at BEFORE UPDATE ON agent_sessions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
