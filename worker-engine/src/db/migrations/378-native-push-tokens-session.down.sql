DROP INDEX IF EXISTS idx_native_push_tokens_session_id;
ALTER TABLE native_push_tokens DROP COLUMN IF EXISTS session_id;
