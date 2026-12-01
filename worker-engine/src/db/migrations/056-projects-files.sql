
CREATE EXTENSION IF NOT EXISTS pg_trgm;
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS vector;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pgvector not available — skipping (RAG path unused in v1)';
END $$;

CREATE TABLE projects (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id          UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name             TEXT NOT NULL CHECK (name <> ''),
  slug             TEXT NOT NULL,
  description      TEXT,
  visibility       TEXT NOT NULL DEFAULT 'team'
                   CHECK (visibility IN ('private', 'team')),
  kind             TEXT NOT NULL DEFAULT 'standard'
                   CHECK (kind IN ('standard', 'inbox')),
  status           TEXT NOT NULL DEFAULT 'active'
                   CHECK (status IN ('active', 'archived')),
  cover_image_path TEXT,
  created_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  archived_at      TIMESTAMPTZ,
  UNIQUE (team_id, slug)
);
CREATE INDEX idx_projects_team_updated ON projects(team_id, updated_at DESC)
  WHERE status = 'active';
CREATE UNIQUE INDEX uq_projects_team_inbox ON projects(team_id)
  WHERE kind = 'inbox';
CREATE TRIGGER trg_projects_updated_at BEFORE UPDATE ON projects
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE project_folders (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id        UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  parent_folder_id  UUID REFERENCES project_folders(id) ON DELETE CASCADE,
  name              TEXT NOT NULL CHECK (name <> ''),
  description       TEXT,
  sort_order        INTEGER NOT NULL DEFAULT 0,
  share_token       TEXT,  -- v2 feature, column reserved today
  created_by        UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at        TIMESTAMPTZ
);
CREATE UNIQUE INDEX idx_project_folders_unique_name ON project_folders(
  project_id,
  COALESCE(parent_folder_id, '00000000-0000-0000-0000-000000000000'::uuid),
  lower(name)
) WHERE deleted_at IS NULL;
CREATE INDEX idx_project_folders_parent ON project_folders(project_id, parent_folder_id)
  WHERE deleted_at IS NULL;
CREATE TRIGGER trg_project_folders_updated_at BEFORE UPDATE ON project_folders
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE OR REPLACE FUNCTION check_folder_cycle() RETURNS TRIGGER AS $$
DECLARE cur UUID := NEW.parent_folder_id; guard INT := 0;
BEGIN
  WHILE cur IS NOT NULL AND guard < 100 LOOP
    IF cur = NEW.id THEN
      RAISE EXCEPTION 'cycle in project_folders: % -> %', NEW.id, NEW.parent_folder_id;
    END IF;
    SELECT parent_folder_id INTO cur FROM project_folders WHERE id = cur;
    guard := guard + 1;
  END LOOP;
  IF guard >= 100 THEN RAISE EXCEPTION 'folder depth >100, cycle suspected'; END IF;
  RETURN NEW;
END;$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_project_folders_cycle_check
  BEFORE INSERT OR UPDATE OF parent_folder_id ON project_folders
  FOR EACH ROW EXECUTE FUNCTION check_folder_cycle();

CREATE TABLE project_files (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id          UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  parent_folder_id    UUID REFERENCES project_folders(id) ON DELETE CASCADE,
  kind                TEXT NOT NULL
                      CHECK (kind IN ('file', 'link', 'video', 'design_md', 'generated_artifact')),
  name                TEXT NOT NULL CHECK (name <> ''),
  mime_type           TEXT,
  size_bytes          BIGINT,
  storage_backend     TEXT NOT NULL DEFAULT 'local'
                      CHECK (storage_backend IN ('local', 'spaces')),
  storage_path        TEXT,
  external_url        TEXT,
  purpose             TEXT,
  agent_context       TEXT,
  labels              JSONB NOT NULL DEFAULT '[]'::jsonb,
  metadata            JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_team_global      BOOLEAN NOT NULL DEFAULT FALSE,
  content_digest      TEXT,                  -- Haiku-generated summary; populator v1.5
  source_run_id       UUID REFERENCES runs(id) ON DELETE SET NULL,  -- kind='generated_artifact'
  current_version_id  UUID,  -- FK wired after project_file_versions below
  upload_status       TEXT NOT NULL DEFAULT 'pending'
                      CHECK (upload_status IN ('pending', 'active', 'failed')),
  upload_idempotency_key UUID,
  uploaded_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at          TIMESTAMPTZ,
  CONSTRAINT project_files_address_for_kind CHECK (
    (kind IN ('file','video','design_md','generated_artifact') AND storage_path IS NOT NULL AND external_url IS NULL) OR
    (kind = 'link' AND external_url IS NOT NULL AND storage_path IS NULL)
  ),
  CONSTRAINT project_files_size_bytes_positive CHECK (
    kind IN ('link', 'generated_artifact') OR (size_bytes IS NOT NULL AND size_bytes > 0)
  )
);
CREATE UNIQUE INDEX idx_project_files_unique_name ON project_files(
  project_id,
  COALESCE(parent_folder_id, '00000000-0000-0000-0000-000000000000'::uuid),
  lower(name)
) WHERE deleted_at IS NULL;
CREATE INDEX idx_project_files_folder ON project_files(project_id, parent_folder_id, upload_status)
  WHERE deleted_at IS NULL;
CREATE INDEX idx_project_files_project_updated ON project_files(project_id, updated_at DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX idx_project_files_kind ON project_files(project_id, kind)
  WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX idx_project_files_one_design_md_per_folder ON project_files(
  project_id,
  COALESCE(parent_folder_id, '00000000-0000-0000-0000-000000000000'::uuid)
) WHERE kind = 'design_md' AND deleted_at IS NULL;
CREATE UNIQUE INDEX idx_project_files_idempotency ON project_files(project_id, upload_idempotency_key)
  WHERE upload_idempotency_key IS NOT NULL;
CREATE INDEX idx_project_files_labels ON project_files USING GIN (labels);
CREATE INDEX idx_project_files_purpose_trgm ON project_files
  USING GIN (purpose gin_trgm_ops) WHERE deleted_at IS NULL AND purpose IS NOT NULL;
CREATE INDEX idx_project_files_source_run ON project_files(source_run_id)
  WHERE source_run_id IS NOT NULL;
CREATE TRIGGER trg_project_files_updated_at BEFORE UPDATE ON project_files
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE project_file_versions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id         UUID NOT NULL REFERENCES project_files(id) ON DELETE CASCADE,
  version_number  INTEGER NOT NULL CHECK (version_number > 0),
  storage_path    TEXT NOT NULL,
  size_bytes      BIGINT NOT NULL,
  checksum_sha256 TEXT,
  change_note     TEXT,
  created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (file_id, version_number)
);
CREATE INDEX idx_file_versions_file ON project_file_versions(file_id, version_number DESC);
ALTER TABLE project_files ADD CONSTRAINT fk_project_files_current_version
  FOREIGN KEY (current_version_id) REFERENCES project_file_versions(id)
  ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE project_canvas_items (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_kind   TEXT NOT NULL CHECK (item_kind IN ('file', 'folder', 'task_artifact')),
  item_id     UUID NOT NULL,
  x           DOUBLE PRECISION NOT NULL DEFAULT 0,
  y           DOUBLE PRECISION NOT NULL DEFAULT 0,
  w           DOUBLE PRECISION NOT NULL DEFAULT 240 CHECK (w > 0),
  h           DOUBLE PRECISION NOT NULL DEFAULT 180 CHECK (h > 0),
  z           INTEGER NOT NULL DEFAULT 0,
  rotation    REAL NOT NULL DEFAULT 0,
  locked      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (project_id, item_kind, item_id)
);
CREATE INDEX idx_canvas_items_project ON project_canvas_items(project_id);
CREATE TRIGGER trg_canvas_items_updated_at BEFORE UPDATE ON project_canvas_items
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE OR REPLACE FUNCTION cleanup_orphan_canvas_items() RETURNS TRIGGER AS $$
BEGIN
  DELETE FROM project_canvas_items
  WHERE item_id = OLD.id AND item_kind = TG_ARGV[0];
  RETURN OLD;
END;$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION cleanup_orphan_canvas_items_on_soft_delete() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL THEN
    DELETE FROM project_canvas_items
    WHERE item_id = OLD.id AND item_kind = TG_ARGV[0];
  END IF;
  RETURN NEW;
END;$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_cleanup_canvas_on_file_delete   AFTER DELETE ON project_files
  FOR EACH ROW EXECUTE FUNCTION cleanup_orphan_canvas_items('file');
CREATE TRIGGER trg_cleanup_canvas_on_folder_delete AFTER DELETE ON project_folders
  FOR EACH ROW EXECUTE FUNCTION cleanup_orphan_canvas_items('folder');
CREATE TRIGGER trg_cleanup_canvas_on_run_delete    AFTER DELETE ON runs
  FOR EACH ROW EXECUTE FUNCTION cleanup_orphan_canvas_items('task_artifact');
CREATE TRIGGER trg_cleanup_canvas_on_file_soft_delete AFTER UPDATE OF deleted_at ON project_files
  FOR EACH ROW EXECUTE FUNCTION cleanup_orphan_canvas_items_on_soft_delete('file');
CREATE TRIGGER trg_cleanup_canvas_on_folder_soft_delete AFTER UPDATE OF deleted_at ON project_folders
  FOR EACH ROW EXECUTE FUNCTION cleanup_orphan_canvas_items_on_soft_delete('folder');

CREATE TABLE chat_scopes (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id     UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  scope_kind  TEXT NOT NULL CHECK (scope_kind IN ('project', 'folder', 'file')),
  project_id  UUID REFERENCES projects(id) ON DELETE CASCADE,
  folder_id   UUID REFERENCES project_folders(id) ON DELETE CASCADE,
  file_id     UUID REFERENCES project_files(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chat_scopes_one_target CHECK (
    (scope_kind = 'project' AND project_id IS NOT NULL AND folder_id IS NULL AND file_id IS NULL) OR
    (scope_kind = 'folder'  AND project_id IS NULL AND folder_id IS NOT NULL AND file_id IS NULL) OR
    (scope_kind = 'file'    AND project_id IS NULL AND folder_id IS NULL AND file_id IS NOT NULL)
  )
);
CREATE INDEX idx_chat_scopes_task    ON chat_scopes(task_id);
CREATE UNIQUE INDEX uq_chat_scopes_task_project ON chat_scopes(task_id)
  WHERE scope_kind = 'project';
CREATE INDEX idx_chat_scopes_project ON chat_scopes(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX idx_chat_scopes_folder  ON chat_scopes(folder_id)  WHERE folder_id  IS NOT NULL;
CREATE INDEX idx_chat_scopes_file    ON chat_scopes(file_id)    WHERE file_id    IS NOT NULL;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS project_id UUID
  REFERENCES projects(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_project_updated ON tasks(project_id, updated_at DESC) WHERE project_id IS NOT NULL;

INSERT INTO projects (team_id, name, slug, description, kind, visibility, status)
SELECT id, 'Inbox', 'inbox',
       'Tasks created before Projects. Move them into named projects when ready.',
       'inbox', 'team', 'active'
FROM teams
ON CONFLICT (team_id, slug) DO NOTHING;

UPDATE tasks t
SET project_id = p.id
FROM projects p
WHERE t.team_id = p.team_id AND p.kind = 'inbox' AND t.project_id IS NULL;

INSERT INTO chat_scopes (task_id, scope_kind, project_id)
SELECT t.id, 'project', t.project_id FROM tasks t
WHERE t.project_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM chat_scopes cs WHERE cs.task_id = t.id);

ALTER TABLE teams ADD COLUMN IF NOT EXISTS design_md TEXT;
ALTER TABLE teams ADD COLUMN IF NOT EXISTS feature_flags JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
    EXECUTE 'ALTER TABLE project_files ADD COLUMN IF NOT EXISTS embedding vector(1536)';
  ELSE
    RAISE WARNING 'pgvector not available — project_files.embedding SKIPPED. Install pgvector and run a follow-up migration.';
  END IF;
END $$;
