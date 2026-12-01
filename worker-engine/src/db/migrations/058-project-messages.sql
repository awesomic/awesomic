
CREATE TABLE project_messages (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id        UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  author_id         UUID REFERENCES users(id) ON DELETE SET NULL,
  body              TEXT NOT NULL CHECK (body <> ''),
  task_id           UUID REFERENCES tasks(id) ON DELETE SET NULL,
  parent_message_id UUID REFERENCES project_messages(id) ON DELETE CASCADE,
  metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at        TIMESTAMPTZ
);

CREATE INDEX idx_project_messages_project_created
  ON project_messages(project_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX idx_project_messages_task
  ON project_messages(task_id)
  WHERE deleted_at IS NULL AND task_id IS NOT NULL;

CREATE INDEX idx_project_messages_parent
  ON project_messages(parent_message_id)
  WHERE deleted_at IS NULL AND parent_message_id IS NOT NULL;

CREATE TRIGGER trg_project_messages_updated_at BEFORE UPDATE ON project_messages
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

INSERT INTO project_messages (project_id, author_id, body, task_id, created_at, updated_at)
SELECT
  t.project_id,
  t.created_by,
  TRIM(t.title),
  t.id,
  t.created_at,
  t.updated_at
FROM tasks t
WHERE t.project_id IS NOT NULL
  AND t.title IS NOT NULL
  AND TRIM(t.title) <> ''
  AND NOT EXISTS (
    SELECT 1 FROM project_messages pm
    WHERE pm.task_id = t.id AND pm.deleted_at IS NULL
  );
