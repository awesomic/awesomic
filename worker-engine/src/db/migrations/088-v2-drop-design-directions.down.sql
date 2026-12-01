CREATE TABLE IF NOT EXISTS design_directions (
  id          UUID PRIMARY KEY,
  run_id      UUID NOT NULL,
  selected_slot TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS design_direction_variants (
  id                    UUID PRIMARY KEY,
  design_direction_id   UUID NOT NULL,
  slot                  TEXT NOT NULL,
  label                 TEXT NOT NULL,
  rubrics               JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
