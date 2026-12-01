CREATE TABLE IF NOT EXISTS agent_provider_child_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  occurrence_id text NOT NULL,
  provider text NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(),
  operational_failure_kind text,
  CONSTRAINT agent_provider_child_observations_occurrence_bounded_check
    CHECK (length(btrim(occurrence_id)) BETWEEN 1 AND 200),
  CONSTRAINT agent_provider_child_observations_failure_kind_check
    CHECK (
      operational_failure_kind IS NULL
      OR operational_failure_kind IN ('runtime', 'transport', 'unavailable', 'no_progress')
    )
);

CREATE INDEX IF NOT EXISTS agent_provider_child_observations_cursor_observed_idx
  ON agent_provider_child_observations (observed_at DESC, id DESC)
  WHERE provider = 'cursor';
