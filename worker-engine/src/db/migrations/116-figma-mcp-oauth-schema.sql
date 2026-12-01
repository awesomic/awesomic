
UPDATE mcp_server_versions version
   SET settings_schema = '{
         "provider":{"type":"string","label":"Connected provider"},
         "workspace":{"type":"string","label":"Connected workspace"},
         "scopes":{"type":"array","label":"Granted OAuth scopes"}
       }'::jsonb,
       secret_schema = '{
         "FIGMA_MCP_ACCESS_TOKEN":{
           "type":"oauth_access_token",
           "label":"Figma OAuth access token",
           "required":true,
           "header":"Authorization",
           "prefix":"Bearer "
         }
       }'::jsonb,
       registry_metadata = '{
         "remote":true,
         "official":true,
         "auth_mode":"provider_oauth",
         "allow_manifest_superset":true,
         "authorization_url":"https://www.figma.com/oauth/mcp",
         "token_url":"https://api.figma.com/v1/oauth/token",
         "registration_endpoint":"https://api.figma.com/v1/oauth/mcp/register",
         "scopes_supported":["mcp:connect"]
       }'::jsonb,
       validation_report = '{
         "seeded": true,
         "source": "https://developers.figma.com/docs/figma-mcp-server/tools-and-prompts/",
         "auth_mode": "provider_oauth",
         "oauth_scope": "mcp:connect",
         "note": "Figma MCP OAuth is required before runtime attach. Only read/search tools are allowlisted at runtime; write-capable official tools are cataloged as always_deny until gateway confirmation exists."
       }'::jsonb
  FROM mcp_servers server
 WHERE server.id = version.server_id
   AND server.slug = 'figma'
   AND version.version_label = 'official-remote'
   AND version.content_digest = 'seed:figma:official-remote';
