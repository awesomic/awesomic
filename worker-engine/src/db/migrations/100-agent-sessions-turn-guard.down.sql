
ALTER TABLE agent_sessions
  DROP COLUMN IF EXISTS failure_count,
  DROP COLUMN IF EXISTS turn_count;
