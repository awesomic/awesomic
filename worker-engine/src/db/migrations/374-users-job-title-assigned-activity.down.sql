DELETE FROM push_deliveries WHERE event IN ('assigned', 'message');
ALTER TABLE push_deliveries DROP CONSTRAINT IF EXISTS push_deliveries_event_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_event_check
  CHECK (event IN ('needs_input', 'failed', 'finished'));
DROP INDEX IF EXISTS idx_tasks_assigned_activity;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_job_title_length_check;
ALTER TABLE users DROP COLUMN IF EXISTS job_title;
