
CREATE TABLE IF NOT EXISTS explore_featured (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_type  TEXT NOT NULL
             CHECK (item_type IN ('gallery_item', 'skill', 'app_toolkit', 'mcp_server', 'agent')),
  item_ref   TEXT NOT NULL CHECK (item_ref <> ''),
  position   INTEGER NOT NULL CHECK (position >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (item_type, item_ref)
);

CREATE INDEX IF NOT EXISTS explore_featured_position_idx
  ON explore_featured (position, created_at, id);

ALTER TABLE skills
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'skill'
  CHECK (kind IN ('skill', 'prompt'));

ALTER TABLE skill_bindings DROP CONSTRAINT IF EXISTS skill_bindings_scope_type_check;
ALTER TABLE skill_bindings ADD CONSTRAINT skill_bindings_scope_type_check
  CHECK (scope_type IN ('team', 'project', 'task', 'prompt', 'agent', 'user'));

ALTER TABLE content_reports DROP CONSTRAINT IF EXISTS content_reports_target_type_check;
ALTER TABLE content_reports ADD CONSTRAINT content_reports_target_type_check
  CHECK (target_type IN ('gallery_item', 'user_profile', 'agent_preview', 'agent_message', 'skill'));


CREATE TABLE IF NOT EXISTS user_app_scopes (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL UNIQUE REFERENCES user_app_connections(id) ON DELETE CASCADE,
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  toolkit       TEXT NOT NULL REFERENCES app_catalog(toolkit) ON DELETE CASCADE,
  scope_type    TEXT NOT NULL CHECK (scope_type IN ('project', 'team')),
  scope_id      UUID NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS user_app_scopes_target_idx
  ON user_app_scopes (scope_type, scope_id, toolkit);
CREATE INDEX IF NOT EXISTS user_app_scopes_user_idx
  ON user_app_scopes (user_id, toolkit);

CREATE TABLE IF NOT EXISTS app_call_log (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES user_app_connections(id) ON DELETE CASCADE,
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  toolkit       TEXT NOT NULL REFERENCES app_catalog(toolkit) ON DELETE CASCADE,
  tool_slug     TEXT NOT NULL CHECK (tool_slug <> ''),
  status        TEXT NOT NULL CHECK (status IN ('ok', 'failed')),
  error_code    TEXT CHECK (error_code IS NULL OR char_length(error_code) BETWEEN 1 AND 64),
  duration_ms   INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  session_id    UUID REFERENCES agent_sessions(id) ON DELETE CASCADE,
  project_id    UUID REFERENCES projects(id) ON DELETE CASCADE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS app_call_log_connection_created_idx
  ON app_call_log (connection_id, created_at DESC);
CREATE INDEX IF NOT EXISTS app_call_log_created_idx
  ON app_call_log (created_at);

ALTER TABLE skills
  ADD COLUMN IF NOT EXISTS cover_url TEXT,
  ADD COLUMN IF NOT EXISTS cover_poster_url TEXT;

ALTER TABLE gallery_media_optimize_jobs
  ADD COLUMN IF NOT EXISTS skill_id UUID REFERENCES skills(id) ON DELETE CASCADE,
  ALTER COLUMN gallery_item_id DROP NOT NULL,
  DROP CONSTRAINT IF EXISTS gallery_media_optimize_jobs_media_column_check,
  ADD CONSTRAINT gallery_media_optimize_jobs_media_column_check
    CHECK (media_column IN ('thumbnail_url', 'submitted_url', 'motion_url', 'cover_url')),
  DROP CONSTRAINT IF EXISTS gallery_media_optimize_jobs_one_owner,
  ADD CONSTRAINT gallery_media_optimize_jobs_one_owner
    CHECK ((gallery_item_id IS NULL) <> (skill_id IS NULL));

CREATE UNIQUE INDEX IF NOT EXISTS gallery_media_optimize_jobs_skill_source_key
  ON gallery_media_optimize_jobs (skill_id, source_url) WHERE skill_id IS NOT NULL;
