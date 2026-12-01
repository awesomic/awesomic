DROP INDEX IF EXISTS user_marketing_visitors_sync_waiting_idx;
ALTER TABLE IF EXISTS user_marketing_visitors
  DROP CONSTRAINT IF EXISTS user_marketing_visitors_sync_skipped_reason_check,
  DROP COLUMN IF EXISTS sync_skipped_reason,
  DROP COLUMN IF EXISTS sync_attempts,
  DROP COLUMN IF EXISTS next_sync_at;
