
ALTER TABLE agent_sessions
  DROP COLUMN IF EXISTS compact_requested_at;
