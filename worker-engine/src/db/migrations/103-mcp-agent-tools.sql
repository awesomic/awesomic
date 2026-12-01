CREATE TABLE IF NOT EXISTS mcp_servers (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug              TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]*[a-z0-9]$'),
  display_name      TEXT NOT NULL CHECK (display_name <> ''),
  description       TEXT NOT NULL CHECK (description <> ''),
  category          TEXT NOT NULL CHECK (category <> ''),
  tags              TEXT[] NOT NULL DEFAULT '{}',
  visibility        TEXT NOT NULL DEFAULT 'public'
                    CHECK (visibility IN ('private', 'team', 'public', 'community')),
  source_kind       TEXT NOT NULL
                    CHECK (source_kind IN ('system', 'verified_remote', 'verified_proxy', 'external_registry', 'team_private')),
  source_url        TEXT,
  source_repo       TEXT,
  owner_team_id     UUID REFERENCES teams(id) ON DELETE CASCADE,
  created_by        UUID REFERENCES users(id) ON DELETE SET NULL,
  status            TEXT NOT NULL DEFAULT 'pending_review'
                    CHECK (status IN ('active', 'pending_review', 'quarantined', 'disabled')),
  latest_version_id UUID,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_mcp_servers_updated_at BEFORE UPDATE ON mcp_servers
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE INDEX IF NOT EXISTS mcp_servers_visibility_status_idx
  ON mcp_servers (visibility, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS mcp_servers_owner_team_idx
  ON mcp_servers (owner_team_id, updated_at DESC)
  WHERE owner_team_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS mcp_servers_category_idx
  ON mcp_servers (category, updated_at DESC);
CREATE INDEX IF NOT EXISTS mcp_servers_tags_idx
  ON mcp_servers USING GIN (tags);

CREATE TABLE IF NOT EXISTS mcp_server_versions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  server_id         UUID NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  version_label     TEXT NOT NULL CHECK (version_label <> ''),
  protocol_version  TEXT NOT NULL CHECK (protocol_version <> ''),
  transport_kind    TEXT NOT NULL
                    CHECK (transport_kind IN ('stdio', 'streamable_http', 'sse_legacy', 'somic_gateway')),
  endpoint_url      TEXT,
  launch_config     JSONB NOT NULL DEFAULT '{}'::jsonb,
  settings_schema   JSONB NOT NULL DEFAULT '{}'::jsonb,
  secret_schema     JSONB NOT NULL DEFAULT '{}'::jsonb,
  tool_manifest     JSONB NOT NULL DEFAULT '[]'::jsonb,
  content_digest    TEXT NOT NULL CHECK (content_digest <> ''),
  registry_name     TEXT,
  registry_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  risk_level        TEXT NOT NULL DEFAULT 'low'
                    CHECK (risk_level IN ('low', 'medium', 'high', 'critical')),
  validation_status TEXT NOT NULL DEFAULT 'pending'
                    CHECK (validation_status IN ('pending', 'passed', 'failed', 'quarantined')),
  validation_report JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (server_id, version_label)
);

CREATE TRIGGER trg_mcp_server_versions_updated_at BEFORE UPDATE ON mcp_server_versions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE INDEX IF NOT EXISTS mcp_server_versions_server_created_idx
  ON mcp_server_versions (server_id, created_at DESC);
CREATE INDEX IF NOT EXISTS mcp_server_versions_validation_idx
  ON mcp_server_versions (validation_status, risk_level);

ALTER TABLE mcp_servers
  ADD CONSTRAINT mcp_servers_latest_version_fkey
  FOREIGN KEY (latest_version_id) REFERENCES mcp_server_versions(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS mcp_installations (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id            UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  server_id          UUID NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  version_id         UUID NOT NULL REFERENCES mcp_server_versions(id) ON DELETE RESTRICT,
  installed_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  status             TEXT NOT NULL DEFAULT 'needs_config'
                     CHECK (status IN ('needs_config', 'configured', 'disabled', 'quarantined', 'revoked')),
  settings           JSONB NOT NULL DEFAULT '{}'::jsonb,
  health_status      TEXT NOT NULL DEFAULT 'unknown'
                     CHECK (health_status IN ('unknown', 'healthy', 'degraded', 'failed')),
  last_checked_at    TIMESTAMPTZ,
  last_error_code    TEXT,
  last_error_message TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (team_id, server_id)
);

CREATE TRIGGER trg_mcp_installations_updated_at BEFORE UPDATE ON mcp_installations
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE INDEX IF NOT EXISTS mcp_installations_team_status_idx
  ON mcp_installations (team_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS mcp_installations_server_idx
  ON mcp_installations (server_id, status);

CREATE TABLE IF NOT EXISTS mcp_installation_secrets (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id UUID NOT NULL REFERENCES mcp_installations(id) ON DELETE CASCADE,
  secret_key      TEXT NOT NULL CHECK (secret_key ~ '^[a-zA-Z0-9_.-]+$'),
  ciphertext      TEXT NOT NULL CHECK (ciphertext <> ''),
  last4           TEXT,
  expires_at      TIMESTAMPTZ,
  rotated_at      TIMESTAMPTZ,
  created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (installation_id, secret_key)
);

CREATE TRIGGER trg_mcp_installation_secrets_updated_at BEFORE UPDATE ON mcp_installation_secrets
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE INDEX IF NOT EXISTS mcp_installation_secrets_installation_idx
  ON mcp_installation_secrets (installation_id);

CREATE TABLE IF NOT EXISTS mcp_bindings (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id         UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  installation_id UUID NOT NULL REFERENCES mcp_installations(id) ON DELETE CASCADE,
  server_id       UUID NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  version_id      UUID NOT NULL REFERENCES mcp_server_versions(id) ON DELETE RESTRICT,
  scope_type      TEXT NOT NULL
                  CHECK (scope_type IN ('team', 'project', 'task', 'prompt', 'agent')),
  scope_id        UUID,
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  priority        INTEGER NOT NULL DEFAULT 100,
  activation_mode TEXT NOT NULL DEFAULT 'available'
                  CHECK (activation_mode IN ('available', 'auto', 'manual_only')),
  settings        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_mcp_bindings_updated_at BEFORE UPDATE ON mcp_bindings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE UNIQUE INDEX IF NOT EXISTS mcp_bindings_unique_scope_idx
  ON mcp_bindings (
    team_id,
    scope_type,
    COALESCE(scope_id, '00000000-0000-0000-0000-000000000000'::uuid),
    installation_id
  );
CREATE INDEX IF NOT EXISTS mcp_bindings_scope_idx
  ON mcp_bindings (team_id, scope_type, scope_id)
  WHERE enabled;
CREATE INDEX IF NOT EXISTS mcp_bindings_installation_idx
  ON mcp_bindings (installation_id, enabled);

CREATE OR REPLACE FUNCTION cleanup_mcp_bindings_for_deleted_scope()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_TABLE_NAME = 'tasks' THEN
    DELETE FROM mcp_bindings WHERE scope_type = 'task' AND scope_id = OLD.id;
  ELSIF TG_TABLE_NAME = 'projects' THEN
    DELETE FROM mcp_bindings WHERE scope_type = 'project' AND scope_id = OLD.id;
  ELSIF TG_TABLE_NAME = 'agent_messages' THEN
    DELETE FROM mcp_bindings WHERE scope_type = 'prompt' AND scope_id = OLD.id;
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_mcp_bindings_cleanup_tasks ON tasks;
CREATE TRIGGER trg_mcp_bindings_cleanup_tasks
  AFTER DELETE ON tasks
  FOR EACH ROW EXECUTE FUNCTION cleanup_mcp_bindings_for_deleted_scope();

DROP TRIGGER IF EXISTS trg_mcp_bindings_cleanup_projects ON projects;
CREATE TRIGGER trg_mcp_bindings_cleanup_projects
  AFTER DELETE ON projects
  FOR EACH ROW EXECUTE FUNCTION cleanup_mcp_bindings_for_deleted_scope();

DROP TRIGGER IF EXISTS trg_mcp_bindings_cleanup_agent_messages ON agent_messages;
CREATE TRIGGER trg_mcp_bindings_cleanup_agent_messages
  AFTER DELETE ON agent_messages
  FOR EACH ROW EXECUTE FUNCTION cleanup_mcp_bindings_for_deleted_scope();

CREATE TABLE IF NOT EXISTS mcp_tool_permissions (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  binding_id                 UUID NOT NULL REFERENCES mcp_bindings(id) ON DELETE CASCADE,
  tool_name                  TEXT NOT NULL CHECK (tool_name <> ''),
  capability_class           TEXT NOT NULL
                             CHECK (capability_class IN ('read', 'search', 'draft', 'write', 'publish', 'schedule', 'delete', 'admin')),
  policy                     TEXT NOT NULL
                             CHECK (policy IN ('always_allow', 'always_ask', 'always_deny')),
  requires_user_confirmation BOOLEAN NOT NULL DEFAULT FALSE,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (binding_id, tool_name)
);

CREATE TRIGGER trg_mcp_tool_permissions_updated_at BEFORE UPDATE ON mcp_tool_permissions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE IF NOT EXISTS mcp_usage_events (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id         UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  installation_id UUID REFERENCES mcp_installations(id) ON DELETE SET NULL,
  binding_id      UUID REFERENCES mcp_bindings(id) ON DELETE SET NULL,
  server_id       UUID REFERENCES mcp_servers(id) ON DELETE SET NULL,
  version_id      UUID REFERENCES mcp_server_versions(id) ON DELETE SET NULL,
  session_id      UUID,
  task_id         UUID,
  message_id      UUID,
  provider        TEXT,
  tool_name       TEXT,
  operation       TEXT NOT NULL CHECK (operation <> ''),
  success         BOOLEAN,
  duration_ms     INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  egress_host     TEXT,
  bytes_in        INTEGER CHECK (bytes_in IS NULL OR bytes_in >= 0),
  bytes_out       INTEGER CHECK (bytes_out IS NULL OR bytes_out >= 0),
  error_code      TEXT,
  redacted_summary TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mcp_usage_events_team_created_idx
  ON mcp_usage_events (team_id, created_at DESC);
CREATE INDEX IF NOT EXISTS mcp_usage_events_installation_created_idx
  ON mcp_usage_events (installation_id, created_at DESC)
  WHERE installation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS mcp_usage_events_task_created_idx
  ON mcp_usage_events (task_id, created_at DESC)
  WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS mcp_usage_events_server_idx
  ON mcp_usage_events (server_id)
  WHERE server_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS mcp_stats (
  server_id            UUID PRIMARY KEY REFERENCES mcp_servers(id) ON DELETE CASCADE,
  total_installs       INTEGER NOT NULL DEFAULT 0 CHECK (total_installs >= 0),
  active_installs      INTEGER NOT NULL DEFAULT 0 CHECK (active_installs >= 0),
  total_calls          INTEGER NOT NULL DEFAULT 0 CHECK (total_calls >= 0),
  successful_calls     INTEGER NOT NULL DEFAULT 0 CHECK (successful_calls >= 0),
  failed_calls         INTEGER NOT NULL DEFAULT 0 CHECK (failed_calls >= 0),
  last_successful_call TIMESTAMPTZ,
  last_failed_call     TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS mcp_oauth_states (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id UUID NOT NULL REFERENCES mcp_installations(id) ON DELETE CASCADE,
  team_id         UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id         UUID REFERENCES users(id) ON DELETE SET NULL,
  state           TEXT NOT NULL UNIQUE CHECK (state <> ''),
  pkce_verifier   TEXT NOT NULL CHECK (pkce_verifier <> ''),
  redirect_target TEXT,
  expires_at      TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mcp_oauth_states_expires_idx
  ON mcp_oauth_states (expires_at);

WITH server_seed(slug, display_name, description, category, tags, source_kind, source_url, status) AS (
  VALUES
    (
      'browser',
      'Browser',
      'Let agents inspect web pages and capture screenshots during research and QA.',
      'Research',
      ARRAY['built-in', 'web', 'screenshots']::text[],
      'system',
      NULL,
      'active'
    ),
    (
      'imagegen',
      'Image Generation',
      'Generate, edit, and render images or videos for design artifacts.',
      'Design',
      ARRAY['built-in', 'images', 'video']::text[],
      'system',
      NULL,
      'active'
    ),
    (
      'deploy',
      'Deploy Preview',
      'Save generated HTML previews and screenshots for review.',
      'Publishing',
      ARRAY['built-in', 'preview', 'html']::text[],
      'system',
      NULL,
      'active'
    ),
    (
      'quality',
      'Quality Review',
      'Score generated artifacts and record structured quality reports.',
      'QA',
      ARRAY['built-in', 'quality', 'review']::text[],
      'system',
      NULL,
      'active'
    ),
    (
      'templates',
      'Templates',
      'Search and load Awesomic Studio design templates for agent-generated work.',
      'Design',
      ARRAY['built-in', 'templates', 'rag']::text[],
      'system',
      NULL,
      'active'
    )
),
upserted_servers AS (
  INSERT INTO mcp_servers (
    slug,
    display_name,
    description,
    category,
    tags,
    visibility,
    source_kind,
    source_url,
    status
  )
  SELECT
    slug,
    display_name,
    description,
    category,
    tags,
    'public',
    source_kind,
    source_url,
    status
  FROM server_seed
  ON CONFLICT (slug) DO UPDATE SET
    display_name = EXCLUDED.display_name,
    description = EXCLUDED.description,
    category = EXCLUDED.category,
    tags = EXCLUDED.tags,
    visibility = EXCLUDED.visibility,
    source_kind = EXCLUDED.source_kind,
    source_url = EXCLUDED.source_url,
    status = EXCLUDED.status
  RETURNING id, slug
),
version_seed(slug, version_label, transport_kind, endpoint_url, launch_config, settings_schema, secret_schema, tool_manifest, risk_level, validation_status, validation_report) AS (
  VALUES
    (
      'browser',
      'system',
      'stdio',
      NULL,
      '{"command":"bun","args":["run","src/tools/mcp-browser.ts"]}'::jsonb,
      '{}'::jsonb,
      '{}'::jsonb,
      '[{"name":"browse_url","label":"Browse URL","capability_class":"read","default_policy":"always_allow"},{"name":"screenshot_page","label":"Screenshot page","capability_class":"read","default_policy":"always_allow"}]'::jsonb,
      'medium',
      'passed',
      '{"seeded":true}'::jsonb
    ),
    (
      'imagegen',
      'system',
      'stdio',
      NULL,
      '{"command":"bun","args":["run","src/tools/mcp-imagegen.ts"]}'::jsonb,
      '{}'::jsonb,
      '{"OPENROUTER_API_KEY":{"label":"OpenRouter API key","required":false}}'::jsonb,
      '[{"name":"generate_image","label":"Generate image","capability_class":"draft","default_policy":"always_allow"},{"name":"edit_image","label":"Edit image","capability_class":"draft","default_policy":"always_allow"},{"name":"generate_video","label":"Generate video","capability_class":"draft","default_policy":"always_allow"}]'::jsonb,
      'medium',
      'passed',
      '{"seeded":true}'::jsonb
    ),
    (
      'deploy',
      'system',
      'stdio',
      NULL,
      '{"command":"bun","args":["run","src/tools/mcp-deploy.ts"]}'::jsonb,
      '{}'::jsonb,
      '{}'::jsonb,
      '[{"name":"deploy_preview","label":"Deploy preview","capability_class":"draft","default_policy":"always_allow"},{"name":"screenshot_page","label":"Screenshot preview","capability_class":"read","default_policy":"always_allow"}]'::jsonb,
      'medium',
      'passed',
      '{"seeded":true}'::jsonb
    ),
    (
      'quality',
      'system',
      'stdio',
      NULL,
      '{"command":"bun","args":["run","src/tools/mcp-quality.ts"]}'::jsonb,
      '{}'::jsonb,
      '{}'::jsonb,
      '[{"name":"score_html","label":"Score HTML","capability_class":"read","default_policy":"always_allow"},{"name":"score_clone_fidelity","label":"Score clone fidelity","capability_class":"read","default_policy":"always_allow"},{"name":"report_quality_review","label":"Report quality review","capability_class":"draft","default_policy":"always_allow"}]'::jsonb,
      'low',
      'passed',
      '{"seeded":true}'::jsonb
    ),
    (
      'templates',
      'system',
      'stdio',
      NULL,
      '{"command":"bun","args":["run","src/tools/mcp-templates-rag.ts"]}'::jsonb,
      '{}'::jsonb,
      '{}'::jsonb,
      '[{"name":"list_templates","label":"List templates","capability_class":"read","default_policy":"always_allow"},{"name":"get_template","label":"Get template","capability_class":"read","default_policy":"always_allow"},{"name":"search_templates","label":"Search templates","capability_class":"search","default_policy":"always_allow"}]'::jsonb,
      'low',
      'passed',
      '{"seeded":true}'::jsonb
    )
),
upserted_versions AS (
  INSERT INTO mcp_server_versions (
    server_id,
    version_label,
    protocol_version,
    transport_kind,
    endpoint_url,
    launch_config,
    settings_schema,
    secret_schema,
    tool_manifest,
    content_digest,
    registry_name,
    registry_metadata,
    risk_level,
    validation_status,
    validation_report
  )
  SELECT
    s.id,
    vs.version_label,
    '2025-06-18',
    vs.transport_kind,
    vs.endpoint_url,
    vs.launch_config,
    vs.settings_schema,
    vs.secret_schema,
    vs.tool_manifest,
    'seed:' || vs.slug || ':' || vs.version_label,
    NULL,
    '{}'::jsonb,
    vs.risk_level,
    vs.validation_status,
    vs.validation_report
  FROM version_seed vs
  JOIN mcp_servers s ON s.slug = vs.slug
  ON CONFLICT (server_id, version_label) DO UPDATE SET
    protocol_version = EXCLUDED.protocol_version,
    transport_kind = EXCLUDED.transport_kind,
    endpoint_url = EXCLUDED.endpoint_url,
    launch_config = EXCLUDED.launch_config,
    settings_schema = EXCLUDED.settings_schema,
    secret_schema = EXCLUDED.secret_schema,
    tool_manifest = EXCLUDED.tool_manifest,
    content_digest = EXCLUDED.content_digest,
    registry_name = EXCLUDED.registry_name,
    registry_metadata = EXCLUDED.registry_metadata,
    risk_level = EXCLUDED.risk_level,
    validation_status = EXCLUDED.validation_status,
    validation_report = EXCLUDED.validation_report
  RETURNING id, server_id
)
UPDATE mcp_servers s
   SET latest_version_id = v.id
  FROM upserted_versions v
 WHERE s.id = v.server_id;

INSERT INTO mcp_stats (server_id)
SELECT id FROM mcp_servers
ON CONFLICT (server_id) DO NOTHING;
