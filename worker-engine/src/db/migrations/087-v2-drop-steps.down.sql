CREATE TABLE IF NOT EXISTS steps (
  id          UUID PRIMARY KEY,
  run_id      UUID NOT NULL,
  phase       TEXT NOT NULL,
  role        TEXT NOT NULL,
  status      TEXT NOT NULL,
  attempt     INTEGER NOT NULL DEFAULT 0,
  started_at  TIMESTAMPTZ,
  ended_at    TIMESTAMPTZ,
  input       JSONB,
  output      JSONB
);
CREATE TABLE IF NOT EXISTS run_consistency_assets (
  run_id              UUID NOT NULL,
  consistency_asset_id UUID NOT NULL,
  PRIMARY KEY (run_id, consistency_asset_id)
);
