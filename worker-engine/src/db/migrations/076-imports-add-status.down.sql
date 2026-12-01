
DROP INDEX IF EXISTS imports_pending_created_idx;
DROP INDEX IF EXISTS imports_pending_task_idx;

ALTER TABLE imports
  DROP COLUMN IF EXISTS status_message,
  DROP COLUMN IF EXISTS status;
