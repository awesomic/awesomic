ALTER TABLE agent_sessions
  DROP COLUMN IF EXISTS last_context_tokens,
  DROP COLUMN IF EXISTS last_context_tokens_at;
