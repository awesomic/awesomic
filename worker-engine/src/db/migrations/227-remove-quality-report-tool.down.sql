UPDATE mcp_server_versions AS version
SET tool_manifest = version.tool_manifest ||
  '[{"name":"report_quality_review","label":"Report quality review","capability_class":"draft","default_policy":"always_allow"}]'::jsonb
FROM mcp_servers AS server
WHERE version.server_id = server.id
  AND server.slug = 'quality'
  AND version.tool_manifest @> '[{"name":"score_html"},{"name":"score_clone_fidelity"}]'::jsonb
  AND NOT version.tool_manifest @> '[{"name":"report_quality_review"}]'::jsonb;
