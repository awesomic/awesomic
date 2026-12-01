
WITH seed AS (
  SELECT ms.id AS server_id, msv.id AS version_id
    FROM mcp_servers ms
    JOIN mcp_server_versions msv ON msv.server_id = ms.id
   WHERE ms.slug = 'video-studio'
     AND msv.content_digest = 'seed:video-studio:workspace-local-v1'
),
safe_seed AS (
  SELECT seed.*
    FROM seed
   WHERE NOT EXISTS (SELECT 1 FROM mcp_installations mi WHERE mi.server_id = seed.server_id)
     AND NOT EXISTS (SELECT 1 FROM mcp_bindings mb WHERE mb.server_id = seed.server_id)
)
UPDATE mcp_servers ms
   SET latest_version_id = NULL
  FROM safe_seed
 WHERE ms.id = safe_seed.server_id
   AND ms.latest_version_id = safe_seed.version_id;

WITH seed AS (
  SELECT ms.id AS server_id, msv.id AS version_id
    FROM mcp_servers ms
    JOIN mcp_server_versions msv ON msv.server_id = ms.id
   WHERE ms.slug = 'video-studio'
     AND msv.content_digest = 'seed:video-studio:workspace-local-v1'
),
safe_seed AS (
  SELECT seed.*
    FROM seed
   WHERE NOT EXISTS (SELECT 1 FROM mcp_installations mi WHERE mi.server_id = seed.server_id)
     AND NOT EXISTS (SELECT 1 FROM mcp_bindings mb WHERE mb.server_id = seed.server_id)
)
DELETE FROM mcp_server_versions msv
 USING safe_seed
 WHERE msv.id = safe_seed.version_id;

DELETE FROM mcp_servers ms
 WHERE ms.slug = 'video-studio'
   AND NOT EXISTS (SELECT 1 FROM mcp_installations mi WHERE mi.server_id = ms.id)
   AND NOT EXISTS (SELECT 1 FROM mcp_bindings mb WHERE mb.server_id = ms.id)
   AND NOT EXISTS (SELECT 1 FROM mcp_server_versions msv WHERE msv.server_id = ms.id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM mcp_server_versions WHERE transport_kind = 'workspace_local') THEN
    ALTER TABLE mcp_server_versions DROP CONSTRAINT IF EXISTS mcp_server_versions_transport_kind_check;
    ALTER TABLE mcp_server_versions
      ADD CONSTRAINT mcp_server_versions_transport_kind_check
      CHECK (transport_kind IN ('stdio', 'streamable_http', 'sse_legacy', 'somic_gateway'));
  END IF;
END $$;
