CREATE TABLE IF NOT EXISTS pipeline_configs (
  slug          TEXT PRIMARY KEY,
  display_name  TEXT NOT NULL,
  phases        JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
