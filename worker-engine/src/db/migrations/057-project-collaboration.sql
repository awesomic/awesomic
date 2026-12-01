
ALTER TABLE projects
  ADD COLUMN default_access TEXT NOT NULL DEFAULT 'edit'
  CHECK (default_access IN ('view', 'edit'));

CREATE TABLE project_collaborators (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('editor', 'viewer')),
  added_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (project_id, user_id)
);
CREATE INDEX idx_project_collaborators_project ON project_collaborators(project_id);
CREATE INDEX idx_project_collaborators_user ON project_collaborators(user_id);
CREATE TRIGGER trg_project_collaborators_updated_at BEFORE UPDATE ON project_collaborators
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE project_activity_events (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  entity_kind   TEXT NOT NULL CHECK (entity_kind IN ('project', 'folder', 'file', 'share')),
  entity_id     UUID,
  action        TEXT NOT NULL
                CHECK (action IN ('created', 'renamed', 'moved', 'uploaded', 'updated', 'deleted', 'shared', 'permission_changed')),
  summary       TEXT NOT NULL CHECK (summary <> ''),
  metadata      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_project_activity_events_project_created
  ON project_activity_events(project_id, created_at DESC);
