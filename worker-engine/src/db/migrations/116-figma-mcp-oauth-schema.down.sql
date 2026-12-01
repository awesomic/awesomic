
UPDATE mcp_server_versions version
   SET settings_schema = '{}'::jsonb,
       secret_schema = '{}'::jsonb,
       registry_metadata = '{"remote":true,"official":true}'::jsonb,
       validation_report = '{
         "seeded": true,
         "source": "https://developers.figma.com/docs/figma-mcp-server/tools-and-prompts/",
         "auth_mode": "provider_oauth",
         "note": "Only read/search tools are allowlisted at runtime; write-capable official tools are cataloged as always_deny until gateway confirmation exists."
       }'::jsonb
  FROM mcp_servers server
 WHERE server.id = version.server_id
   AND server.slug = 'figma'
   AND version.version_label = 'official-remote'
   AND version.content_digest = 'seed:figma:official-remote';
