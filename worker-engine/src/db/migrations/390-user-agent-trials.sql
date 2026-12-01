
CREATE TABLE IF NOT EXISTS user_agent_trials (
  user_id               UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  identity_key          TEXT NOT NULL UNIQUE,
  started_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at               TIMESTAMPTZ NOT NULL,
  daily_allowance_cents INTEGER NOT NULL CHECK (daily_allowance_cents >= 0),
  ended_at              TIMESTAMPTZ NULL,
  end_reason            TEXT NULL CHECK (end_reason IN ('expired', 'upgraded')),
  started_by_task_id    UUID NULL REFERENCES tasks(id) ON DELETE SET NULL,
  CHECK (ends_at > started_at),
  CHECK ((ended_at IS NULL) = (end_reason IS NULL))
);
