ALTER TABLE users ADD COLUMN IF NOT EXISTS job_title TEXT NULL;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_job_title_length_check') THEN
    ALTER TABLE users
      ADD CONSTRAINT users_job_title_length_check CHECK (job_title IS NULL OR char_length(job_title) <= 80);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_tasks_assigned_activity
  ON tasks (assigned_to, last_activity_at DESC, id DESC)
  WHERE assigned_to IS NOT NULL;

ALTER TABLE push_deliveries DROP CONSTRAINT IF EXISTS push_deliveries_event_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_event_check
  CHECK (event IN ('needs_input', 'failed', 'finished', 'assigned', 'message'));
