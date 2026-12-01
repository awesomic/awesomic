ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS requested_model TEXT;
