
CREATE TABLE IF NOT EXISTS task_planner_decisions (
  task_id          UUID PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id          UUID NULL REFERENCES teams(id) ON DELETE CASCADE,
  model            TEXT NOT NULL,
  outcome          TEXT NOT NULL CHECK (outcome IN ('questions', 'complete', 'failed')),
  reason           TEXT NULL CHECK (reason IN ('no_credit', 'provider_error', 'unusable_reply', 'cancelled')),
  task_type        TEXT NULL,
  intent           TEXT NULL,
  latency_ms       INTEGER NOT NULL CHECK (latency_ms >= 0),
  rounds           JSONB NOT NULL DEFAULT '[]'::jsonb,
  plan_steps       JSONB NOT NULL DEFAULT '[]'::jsonb,
  adjusted_count   INTEGER NOT NULL DEFAULT 0 CHECK (adjusted_count >= 0),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((outcome = 'failed') = (reason IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS task_planner_decisions_created_idx ON task_planner_decisions (created_at);
CREATE INDEX IF NOT EXISTS task_planner_decisions_user_idx ON task_planner_decisions (user_id);
CREATE INDEX IF NOT EXISTS task_planner_decisions_team_idx ON task_planner_decisions (team_id);

CREATE TABLE IF NOT EXISTS task_planner_claims (
  task_id     UUID PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  claim_id    UUID NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL
);
