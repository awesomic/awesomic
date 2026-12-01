
CREATE TABLE IF NOT EXISTS runs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id         UUID NOT NULL,
  status          TEXT NOT NULL DEFAULT 'accepted',
  current_step_id TEXT,
  idempotency_key TEXT UNIQUE NOT NULL,
  session_id      UUID,
  role            TEXT NOT NULL,
  error           TEXT,
  started_at      TIMESTAMPTZ DEFAULT NOW(),
  ended_at        TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS run_events (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id          UUID NOT NULL REFERENCES runs(id),
  seq             INTEGER NOT NULL,
  type            TEXT NOT NULL,
  payload         JSONB NOT NULL DEFAULT '{}',
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (run_id, seq)
);

CREATE TABLE IF NOT EXISTS agent_sessions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id            UUID NOT NULL REFERENCES runs(id),
  role              TEXT NOT NULL,
  sdk_session_id    TEXT,
  status            TEXT NOT NULL DEFAULT 'idle',
  last_heartbeat_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS steps (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id          UUID NOT NULL REFERENCES runs(id),
  phase           TEXT NOT NULL,
  role            TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending',
  input           JSONB NOT NULL DEFAULT '{}',
  output          JSONB,
  attempt         INTEGER NOT NULL DEFAULT 0,
  timeout_ms      INTEGER NOT NULL DEFAULT 900000,
  started_at      TIMESTAMPTZ,
  ended_at        TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS step_artifacts (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  step_id         UUID NOT NULL REFERENCES steps(id),
  run_id          UUID NOT NULL REFERENCES runs(id),
  version         INTEGER NOT NULL DEFAULT 1,
  type            TEXT NOT NULL,
  url             TEXT,
  meta            JSONB NOT NULL DEFAULT '{}',
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id);
CREATE INDEX IF NOT EXISTS idx_runs_idempotency ON runs(idempotency_key);
CREATE INDEX IF NOT EXISTS idx_events_run ON run_events(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_sessions_run ON agent_sessions(run_id);
CREATE INDEX IF NOT EXISTS idx_steps_run ON steps(run_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_step ON step_artifacts(step_id);
