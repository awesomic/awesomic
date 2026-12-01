ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS last_context_tokens integer,
  ADD COLUMN IF NOT EXISTS last_context_tokens_at timestamptz;
