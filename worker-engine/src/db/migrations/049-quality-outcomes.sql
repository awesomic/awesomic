
CREATE TABLE IF NOT EXISTS quality_outcomes (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id        UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  phase         TEXT NOT NULL,
  scope         TEXT NOT NULL CHECK (scope IN ('slide', 'deck', 'page', 'landing_page')),
  gate          TEXT NOT NULL CHECK (gate IN ('PASSED', 'FAILED')),
  overall_score INTEGER,
  issues        JSONB NOT NULL DEFAULT '[]'::jsonb,
  grade         INTEGER CHECK (grade IS NULL OR (grade >= 0 AND grade <= 10)),
  recorded_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_quality_outcomes_run_id
  ON quality_outcomes (run_id);

CREATE INDEX IF NOT EXISTS idx_quality_outcomes_recorded_at
  ON quality_outcomes (recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_quality_outcomes_scope_gate_recorded_at
  ON quality_outcomes (scope, gate, recorded_at DESC);
