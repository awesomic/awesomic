DROP TABLE IF EXISTS marketplace_webhook_events;
DROP TABLE IF EXISTS marketplace_tasks;
DROP TABLE IF EXISTS marketplace_identities;
DROP TABLE IF EXISTS marketplace_connections;

DROP INDEX IF EXISTS projects_team_marketplace_project_unique;
ALTER TABLE projects DROP COLUMN IF EXISTS marketplace_project_id;

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_source_check;
ALTER TABLE tasks DROP COLUMN IF EXISTS source;
