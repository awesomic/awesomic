
CREATE TABLE IF NOT EXISTS agent_task_comments (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id                UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  session_id             UUID REFERENCES agent_sessions(id) ON DELETE SET NULL,
  source_comment_id      UUID UNIQUE REFERENCES element_comments(id) ON DELETE SET NULL,
  source_run_id          UUID REFERENCES runs(id) ON DELETE SET NULL,
  target_artifact_run_id UUID REFERENCES runs(id) ON DELETE SET NULL,
  step_id                TEXT NOT NULL DEFAULT 'index',
  artifact_version       INT NOT NULL DEFAULT 1,
  node_id                TEXT,
  x                      DOUBLE PRECISION,
  y                      DOUBLE PRECISION,
  text                   TEXT NOT NULL CHECK (btrim(text) <> ''),
  status                 TEXT NOT NULL DEFAULT 'open'
                         CHECK (status IN ('open', 'in_progress', 'resolved')),
  author                 TEXT,
  viewport               TEXT NOT NULL DEFAULT 'desktop'
                         CHECK (viewport IN ('desktop', 'tablet', 'mobile')),
  target_path            TEXT NOT NULL DEFAULT 'index.html',
  target_artifact_phase  TEXT,
  page_slug              TEXT NOT NULL DEFAULT 'index',
  scope                  TEXT NOT NULL DEFAULT 'page'
                         CHECK (scope IN ('page', 'shared')),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at            TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS agent_task_comments_task_created_idx
  ON agent_task_comments(task_id, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS agent_task_comments_session_idx
  ON agent_task_comments(session_id)
  WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_task_comments_open_idx
  ON agent_task_comments(task_id, status)
  WHERE status <> 'resolved';
CREATE INDEX IF NOT EXISTS agent_task_comments_source_run_idx
  ON agent_task_comments(source_run_id)
  WHERE source_run_id IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'trg_agent_task_comments_updated_at'
  ) THEN
    CREATE TRIGGER trg_agent_task_comments_updated_at
      BEFORE UPDATE ON agent_task_comments
      FOR EACH ROW EXECUTE FUNCTION update_updated_at();
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS agent_file_usage (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id           UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  session_id        UUID REFERENCES agent_sessions(id) ON DELETE SET NULL,
  source_usage_id   UUID UNIQUE REFERENCES project_file_usage(id) ON DELETE SET NULL,
  source_run_id     UUID REFERENCES runs(id) ON DELETE SET NULL,
  file_id           UUID NOT NULL REFERENCES project_files(id) ON DELETE CASCADE,
  file_version_id   UUID REFERENCES project_file_versions(id) ON DELETE SET NULL,
  path              TEXT,
  phase             TEXT NOT NULL DEFAULT 'workspace_seed',
  role              TEXT NOT NULL DEFAULT 'agent',
  usage_type        TEXT NOT NULL CHECK (usage_type IN (
    'reused_asset','reference_only','content_source','brand_rule','edited'
  )),
  recorded_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agent_file_usage_task_recorded_idx
  ON agent_file_usage(task_id, recorded_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS agent_file_usage_session_idx
  ON agent_file_usage(session_id)
  WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_file_usage_file_idx
  ON agent_file_usage(file_id);
CREATE INDEX IF NOT EXISTS agent_file_usage_source_run_idx
  ON agent_file_usage(source_run_id)
  WHERE source_run_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS agent_file_usage_session_file_unique
  ON agent_file_usage(task_id, session_id, file_id, phase, role, usage_type)
  WHERE session_id IS NOT NULL AND source_usage_id IS NULL;

INSERT INTO agent_task_comments (
  task_id,
  session_id,
  source_comment_id,
  source_run_id,
  target_artifact_run_id,
  step_id,
  artifact_version,
  node_id,
  x,
  y,
  text,
  status,
  author,
  viewport,
  target_path,
  target_artifact_phase,
  page_slug,
  scope,
  created_at,
  updated_at,
  resolved_at
)
SELECT
  r.task_id,
  NULL,
  ec.id,
  ec.run_id,
  ec.target_artifact_run_id,
  ec.step_id,
  ec.artifact_version,
  ec.node_id,
  ec.x,
  ec.y,
  ec.text,
  ec.status,
  ec.author,
  COALESCE(NULLIF(ec.viewport, ''), 'desktop'),
  CASE
    WHEN COALESCE(NULLIF(ec.page_slug, ''), 'index') = 'index' THEN 'index.html'
    ELSE COALESCE(NULLIF(ec.page_slug, ''), 'index') || '.html'
  END,
  ec.target_artifact_phase,
  COALESCE(NULLIF(ec.page_slug, ''), 'index'),
  COALESCE(NULLIF(ec.scope, ''), 'page'),
  ec.created_at,
  COALESCE(ec.resolved_at, ec.created_at),
  ec.resolved_at
FROM element_comments ec
JOIN runs r ON r.id = ec.run_id
ON CONFLICT (source_comment_id) DO NOTHING;

INSERT INTO agent_file_usage (
  task_id,
  session_id,
  source_usage_id,
  source_run_id,
  file_id,
  file_version_id,
  path,
  phase,
  role,
  usage_type,
  recorded_at
)
SELECT
  r.task_id,
  NULL,
  pfu.id,
  pfu.run_id,
  pfu.file_id,
  pfu.file_version_id,
  pf.name,
  pfu.phase,
  pfu.role,
  pfu.usage_type,
  pfu.recorded_at
FROM project_file_usage pfu
JOIN runs r ON r.id = pfu.run_id
JOIN project_files pf ON pf.id = pfu.file_id
ON CONFLICT (source_usage_id) DO NOTHING;
