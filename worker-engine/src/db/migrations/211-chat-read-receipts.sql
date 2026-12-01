CREATE TABLE IF NOT EXISTS chat_read_receipts (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  last_read_activity_at TIMESTAMPTZ NOT NULL,
  viewed_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id, task_id)
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chat_read_receipts_activity_not_after_viewed'
      AND conrelid = 'chat_read_receipts'::regclass
  ) THEN
    ALTER TABLE chat_read_receipts
      ADD CONSTRAINT chat_read_receipts_activity_not_after_viewed
      CHECK (last_read_activity_at <= viewed_at);
  END IF;
END $$;
