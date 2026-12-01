
CREATE TABLE usage_records (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id          UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  user_id         UUID REFERENCES users(id) ON DELETE SET NULL,
  team_id         UUID REFERENCES teams(id) ON DELETE SET NULL,
  type            TEXT NOT NULL CHECK (type IN ('token', 'image_gen', 'video_gen')),
  model           TEXT NOT NULL,
  input_tokens    INTEGER NOT NULL DEFAULT 0,
  output_tokens   INTEGER NOT NULL DEFAULT 0,
  cost_usd        NUMERIC(10, 6) NOT NULL DEFAULT 0,
  phase           TEXT,          -- pipeline step (e.g. 'ui_design', 'research')
  role            TEXT,          -- agent role (e.g. 'ui_designer', 'researcher')
  recorded_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_usage_records_run        ON usage_records(run_id);
CREATE INDEX idx_usage_records_user       ON usage_records(user_id);
CREATE INDEX idx_usage_records_team       ON usage_records(team_id);
CREATE INDEX idx_usage_records_recorded   ON usage_records(recorded_at DESC);
CREATE INDEX idx_usage_records_type       ON usage_records(type);

CREATE INDEX idx_usage_records_team_date  ON usage_records(team_id, recorded_at DESC);
CREATE INDEX idx_usage_records_user_date  ON usage_records(user_id, recorded_at DESC);
