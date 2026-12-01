
ALTER TABLE mcp_server_versions DROP CONSTRAINT IF EXISTS mcp_server_versions_transport_kind_check;
ALTER TABLE mcp_server_versions
  ADD CONSTRAINT mcp_server_versions_transport_kind_check
  CHECK (transport_kind IN ('stdio', 'streamable_http', 'sse_legacy', 'somic_gateway', 'workspace_local'));

INSERT INTO mcp_servers (
  slug,
  display_name,
  description,
  category,
  tags,
  visibility,
  source_kind,
  source_url,
  source_repo,
  status
)
VALUES (
  'video-studio',
  'Video Studio',
  'Render real videos from project content with a workspace-local programmatic motion engine.',
  'Media',
  ARRAY['verified', 'video', 'motion', 'react', 'remotion']::text[],
  'public',
  'verified_proxy',
  'https://www.remotion.dev',
  'https://github.com/remotion-dev/remotion',
  'active'
)
ON CONFLICT (slug) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  description = EXCLUDED.description,
  category = EXCLUDED.category,
  tags = EXCLUDED.tags,
  visibility = EXCLUDED.visibility,
  source_kind = EXCLUDED.source_kind,
  source_url = EXCLUDED.source_url,
  source_repo = EXCLUDED.source_repo,
  status = EXCLUDED.status;

WITH upserted_version AS (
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
    id,
    'workspace-local-v1',
    '2025-06-18',
    'workspace_local',
    NULL,
    '{}'::jsonb,
    '{}'::jsonb,
    '{}'::jsonb,
    '[
      {
        "name": "render_video",
        "label": "Render video",
        "capability_class": "write",
        "default_policy": "always_allow",
        "description": "Render a Remotion composition from project files into an .mp4 in the task workspace.",
        "external_system": "Video Studio",
        "data_sensitivity": "low",
        "reversible": true,
        "idempotent": false
      }
    ]'::jsonb,
    'seed:video-studio:workspace-local-v1',
    'awesomic/video-studio',
    '{
      "workspace_local": true,
      "engine": "remotion",
      "remotion_version_checked": "4.0.484",
      "setup_modes": ["team", "project", "task"],
      "installation_guide": {
        "summary": "Enable Video Studio for a scope, then ask an agent to create a project video.",
        "steps": [
          "Add Video Studio from Apps.",
          "Enable it for the team, project, or task scope.",
          "Ask for a programmatic video from project content."
        ],
        "docs_url": "https://www.remotion.dev/docs"
      }
    }'::jsonb,
    'low',
    'passed',
    '{
      "seeded": true,
      "runtime_scope": "workspace-local capability; no remote endpoint to probe",
      "evidence": "ship-loop local wrapper render and screenshot QA"
    }'::jsonb
  FROM mcp_servers
  WHERE slug = 'video-studio'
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
  FROM upserted_version v
 WHERE s.id = v.server_id;

INSERT INTO mcp_stats (server_id)
SELECT id FROM mcp_servers WHERE slug = 'video-studio'
ON CONFLICT (server_id) DO NOTHING;
