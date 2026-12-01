CREATE TABLE IF NOT EXISTS quality_outcomes (
  id              UUID PRIMARY KEY,
  run_id          UUID NOT NULL,
  step_id         UUID,
  gate            TEXT NOT NULL,
  overall_score   INTEGER NOT NULL DEFAULT 0,
  image_quality   JSONB NOT NULL DEFAULT '{}'::jsonb,
  marketing_areas JSONB NOT NULL DEFAULT '[]'::jsonb,
  issues          JSONB NOT NULL DEFAULT '[]'::jsonb,
  assessment      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
