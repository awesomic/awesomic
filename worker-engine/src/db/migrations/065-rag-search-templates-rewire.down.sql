
UPDATE role_configs
SET
  allowed_tools = '[]'::jsonb,
  mcp_servers = '{}'::jsonb,
  updated_at = NOW()
WHERE slug = 'ux_designer';

UPDATE role_configs
SET
  allowed_tools = (
    SELECT jsonb_agg(t)
      FROM jsonb_array_elements(allowed_tools) AS t
     WHERE t::text <> '"search_templates_rag"'
  ),
  mcp_servers = mcp_servers - 'templates_rag',
  updated_at = NOW()
WHERE slug IN ('ui_designer', 'ui_designer_presentations');

UPDATE role_configs
SET
  allowed_tools = '[]'::jsonb,
  mcp_servers = '{}'::jsonb,
  updated_at = NOW()
WHERE slug = 'content_strategy';
