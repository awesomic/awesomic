ALTER TABLE tasks ADD COLUMN archived_at TIMESTAMPTZ;

CREATE INDEX idx_tasks_active_created ON tasks(created_at DESC) WHERE archived_at IS NULL;
CREATE INDEX idx_tasks_active_project_updated ON tasks(project_id, updated_at DESC)
  WHERE archived_at IS NULL AND project_id IS NOT NULL;
