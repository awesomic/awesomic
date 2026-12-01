DROP TABLE IF EXISTS marketplace_task_assignments;
ALTER TABLE project_collaborators DROP COLUMN IF EXISTS source;
ALTER TABLE projects DROP COLUMN IF EXISTS marketplace_task_hash;
ALTER TABLE teams DROP COLUMN IF EXISTS shared_credits_enabled;
