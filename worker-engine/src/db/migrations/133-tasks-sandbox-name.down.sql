DROP INDEX IF EXISTS tasks_sandbox_name_idx;
ALTER TABLE tasks DROP COLUMN IF EXISTS sandbox_name;
