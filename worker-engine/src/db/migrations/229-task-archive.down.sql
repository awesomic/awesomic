DROP INDEX IF EXISTS idx_tasks_active_project_updated;
DROP INDEX IF EXISTS idx_tasks_active_created;
ALTER TABLE tasks DROP COLUMN IF EXISTS archived_at;
