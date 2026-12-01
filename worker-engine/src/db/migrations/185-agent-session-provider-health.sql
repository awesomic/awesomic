ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS provider_observed_at timestamptz,
  ADD COLUMN IF NOT EXISTS provider_operational_failure_kind text;

ALTER TABLE agent_sessions
  DROP CONSTRAINT IF EXISTS agent_sessions_provider_operational_failure_kind_check,
  ADD CONSTRAINT agent_sessions_provider_operational_failure_kind_check
    CHECK (
      provider_operational_failure_kind IS NULL
      OR provider_operational_failure_kind IN ('runtime', 'transport', 'unavailable', 'no_progress')
    ),
  DROP CONSTRAINT IF EXISTS agent_sessions_provider_observation_consistency_check,
  ADD CONSTRAINT agent_sessions_provider_observation_consistency_check
    CHECK (
      provider_operational_failure_kind IS NULL
      OR provider_observed_at IS NOT NULL
    );

CREATE INDEX IF NOT EXISTS agent_sessions_cursor_provider_observed_idx
  ON agent_sessions (provider_observed_at DESC, id DESC)
  WHERE provider = 'cursor' AND provider_observed_at IS NOT NULL;
