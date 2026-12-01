CREATE TABLE IF NOT EXISTS skills (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug              TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]*[a-z0-9]$'),
  name              TEXT NOT NULL CHECK (name <> ''),
  description       TEXT NOT NULL CHECK (description <> ''),
  long_description  TEXT,
  owner_team_id     UUID REFERENCES teams(id) ON DELETE CASCADE,
  created_by        UUID REFERENCES users(id) ON DELETE CASCADE,
  visibility        TEXT NOT NULL DEFAULT 'team'
                    CHECK (visibility IN ('private', 'team', 'public', 'community')),
  category          TEXT NOT NULL CHECK (category <> ''),
  tags              TEXT[] NOT NULL DEFAULT '{}',
  source_kind       TEXT NOT NULL
                    CHECK (source_kind IN ('system', 'manual', 'github')),
  source_url        TEXT,
  source_repo       TEXT,
  source_path       TEXT,
  license           TEXT,
  status            TEXT NOT NULL DEFAULT 'draft'
                    CHECK (status IN ('draft', 'active', 'archived', 'quarantined')),
  latest_version_id UUID,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_skills_updated_at BEFORE UPDATE ON skills
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE INDEX IF NOT EXISTS skills_visibility_status_idx
  ON skills (visibility, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS skills_owner_team_idx
  ON skills (owner_team_id, updated_at DESC)
  WHERE owner_team_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS skills_category_idx
  ON skills (category, updated_at DESC);

CREATE INDEX IF NOT EXISTS skills_tags_idx
  ON skills USING GIN (tags);

CREATE TABLE IF NOT EXISTS skill_versions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_id          UUID NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  version_label     TEXT NOT NULL CHECK (version_label <> ''),
  content_digest    TEXT NOT NULL CHECK (content_digest <> ''),
  source_commit_sha TEXT,
  storage_path      TEXT,
  manifest          JSONB NOT NULL DEFAULT '{}'::jsonb,
  file_count        INTEGER NOT NULL CHECK (file_count >= 0),
  size_bytes        BIGINT NOT NULL CHECK (size_bytes >= 0),
  validation_status TEXT NOT NULL DEFAULT 'pending'
                    CHECK (validation_status IN ('pending', 'passed', 'failed')),
  risk_level        TEXT NOT NULL DEFAULT 'low'
                    CHECK (risk_level IN ('low', 'medium', 'high')),
  created_by        UUID REFERENCES users(id) ON DELETE CASCADE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (skill_id, content_digest)
);

CREATE INDEX IF NOT EXISTS skill_versions_skill_created_idx
  ON skill_versions (skill_id, created_at DESC);

ALTER TABLE skills
  ADD CONSTRAINT skills_latest_version_fkey
  FOREIGN KEY (latest_version_id) REFERENCES skill_versions(id) ON DELETE CASCADE;

CREATE TABLE IF NOT EXISTS skill_bindings (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_id   UUID NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  version_id UUID REFERENCES skill_versions(id) ON DELETE CASCADE,
  team_id    UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL
             CHECK (scope_type IN ('team', 'project', 'task', 'prompt', 'agent')),
  scope_id   UUID,
  enabled    BOOLEAN NOT NULL DEFAULT TRUE,
  priority   INTEGER NOT NULL DEFAULT 0,
  settings   JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by UUID REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS skill_bindings_unique_scope_idx
  ON skill_bindings (
    team_id,
    scope_type,
    COALESCE(scope_id, '00000000-0000-0000-0000-000000000000'::uuid),
    skill_id
  );

CREATE INDEX IF NOT EXISTS skill_bindings_skill_idx
  ON skill_bindings (skill_id, enabled);

CREATE INDEX IF NOT EXISTS skill_bindings_scope_idx
  ON skill_bindings (team_id, scope_type, scope_id)
  WHERE enabled;

CREATE TABLE IF NOT EXISTS skill_likes (
  skill_id   UUID NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (skill_id, user_id)
);

CREATE INDEX IF NOT EXISTS skill_likes_user_idx
  ON skill_likes (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS skill_usage_events (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_id     UUID REFERENCES skills(id) ON DELETE CASCADE,
  version_id   UUID REFERENCES skill_versions(id) ON DELETE CASCADE,
  team_id      UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id      UUID REFERENCES users(id) ON DELETE CASCADE,
  task_id      UUID REFERENCES tasks(id) ON DELETE CASCADE,
  session_id   UUID REFERENCES agent_sessions(id) ON DELETE CASCADE,
  source_scope TEXT NOT NULL CHECK (source_scope <> ''),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS skill_usage_events_skill_created_idx
  ON skill_usage_events (skill_id, created_at DESC);

CREATE INDEX IF NOT EXISTS skill_usage_events_team_created_idx
  ON skill_usage_events (team_id, created_at DESC);

CREATE TABLE IF NOT EXISTS skill_stats (
  skill_id       UUID PRIMARY KEY REFERENCES skills(id) ON DELETE CASCADE,
  likes_count    INTEGER NOT NULL DEFAULT 0 CHECK (likes_count >= 0),
  installs_count INTEGER NOT NULL DEFAULT 0 CHECK (installs_count >= 0),
  runs_count     INTEGER NOT NULL DEFAULT 0 CHECK (runs_count >= 0),
  last_used_at   TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS skill_sync_runs (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_url        TEXT NOT NULL CHECK (source_url <> ''),
  source_repo       TEXT,
  source_path       TEXT,
  source_commit_sha TEXT,
  status            TEXT NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  discovered_count  INTEGER NOT NULL DEFAULT 0 CHECK (discovered_count >= 0),
  imported_count    INTEGER NOT NULL DEFAULT 0 CHECK (imported_count >= 0),
  error             TEXT,
  created_by        UUID REFERENCES users(id) ON DELETE CASCADE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at       TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS skill_sync_runs_created_idx
  ON skill_sync_runs (created_at DESC);

WITH system_skill_seed(slug, name, description, category, tags) AS (
  VALUES
    (
      'artifact-planning',
      'Artifact Planning',
      'Decide whether a request should be answered in chat or produce files, then choose the right artifact shape.',
      'Project Ops',
      ARRAY['artifacts', 'planning', 'workspace']::text[]
    ),
    (
      'workspace-safety',
      'Workspace Safety',
      'Keep generated work inside Awesomic Studio workspace boundaries and treat user-provided files as untrusted context.',
      'Project Ops',
      ARRAY['safety', 'workspace', 'boundaries']::text[]
    )
),
upserted AS (
  INSERT INTO skills (
    slug,
    name,
    description,
    visibility,
    category,
    tags,
    source_kind,
    source_path,
    license,
    status
  )
  SELECT
    slug,
    name,
    description,
    'public',
    category,
    tags,
    'system',
    'worker-engine/src/agent/capabilities/skills/' || slug,
    'Awesomic Studio system',
    'active'
  FROM system_skill_seed
  ON CONFLICT (slug) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    visibility = EXCLUDED.visibility,
    category = EXCLUDED.category,
    tags = EXCLUDED.tags,
    source_kind = EXCLUDED.source_kind,
    source_path = EXCLUDED.source_path,
    license = EXCLUDED.license,
    status = EXCLUDED.status
  RETURNING id
)
INSERT INTO skill_stats (skill_id)
SELECT id FROM upserted
ON CONFLICT (skill_id) DO NOTHING;
