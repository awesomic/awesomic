
ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS compact_requested_at TIMESTAMPTZ;
