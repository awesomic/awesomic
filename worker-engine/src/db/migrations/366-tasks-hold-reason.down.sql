ALTER TABLE tasks DROP CONSTRAINT IF EXISTS chk_tasks_hold_reason;
UPDATE tasks SET hold_reason = NULL WHERE hold_reason IS NOT NULL;
ALTER TABLE tasks DROP COLUMN IF EXISTS hold_reason;
