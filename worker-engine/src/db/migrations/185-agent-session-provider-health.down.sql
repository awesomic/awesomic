DROP INDEX IF EXISTS agent_sessions_cursor_provider_observed_idx;

ALTER TABLE agent_sessions
  DROP CONSTRAINT IF EXISTS agent_sessions_provider_observation_consistency_check,
  DROP CONSTRAINT IF EXISTS agent_sessions_provider_operational_failure_kind_check,
  DROP COLUMN IF EXISTS provider_operational_failure_kind,
  DROP COLUMN IF EXISTS provider_observed_at;
