DROP INDEX IF EXISTS idx_tasks_assigned_to;
ALTER TABLE tasks DROP COLUMN IF EXISTS assigned_to;
