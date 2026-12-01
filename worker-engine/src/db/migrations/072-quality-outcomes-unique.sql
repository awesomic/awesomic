
CREATE UNIQUE INDEX IF NOT EXISTS quality_outcomes_run_phase_unique
  ON quality_outcomes (run_id, phase);
