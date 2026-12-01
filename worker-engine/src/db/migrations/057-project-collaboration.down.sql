
DROP INDEX IF EXISTS idx_project_activity_events_project_created;
DROP TABLE IF EXISTS project_activity_events;

DROP TRIGGER IF EXISTS trg_project_collaborators_updated_at ON project_collaborators;
DROP INDEX IF EXISTS idx_project_collaborators_user;
DROP INDEX IF EXISTS idx_project_collaborators_project;
DROP TABLE IF EXISTS project_collaborators;

ALTER TABLE projects
  DROP COLUMN IF EXISTS default_access;
