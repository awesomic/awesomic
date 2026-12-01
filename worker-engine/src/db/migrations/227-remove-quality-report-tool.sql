UPDATE mcp_server_versions AS version
SET tool_manifest = COALESCE((
  SELECT jsonb_agg(tool)
  FROM jsonb_array_elements(version.tool_manifest) AS tool
  WHERE tool->>'name' <> 'report_quality_review'
), '[]'::jsonb)
FROM mcp_servers AS server
WHERE version.server_id = server.id
  AND server.slug = 'quality'
  AND version.tool_manifest @> '[{"name":"report_quality_review"}]'::jsonb;
