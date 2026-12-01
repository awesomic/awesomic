ALTER TABLE native_push_tokens
  ADD COLUMN IF NOT EXISTS session_id UUID REFERENCES sessions(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_native_push_tokens_session_id ON native_push_tokens(session_id);
