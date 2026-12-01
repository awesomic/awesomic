
ALTER TABLE user_marketing_visitors
  ADD COLUMN IF NOT EXISTS next_sync_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS sync_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sync_skipped_reason TEXT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'user_marketing_visitors_sync_skipped_reason_check'
       AND conrelid = 'user_marketing_visitors'::regclass
  ) THEN
    ALTER TABLE user_marketing_visitors
      ADD CONSTRAINT user_marketing_visitors_sync_skipped_reason_check
      CHECK (sync_skipped_reason IN ('user_limit'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS user_marketing_visitors_sync_waiting_idx
  ON user_marketing_visitors (user_id, linked_at DESC)
  WHERE synced_at IS NULL AND sync_skipped_reason IS NULL;
