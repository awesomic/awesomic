
UPDATE role_configs
SET
  allowed_tools = '["search_templates_rag"]'::jsonb,
  mcp_servers = '{"templates_rag": {"command": "bun", "args": ["run", "src/tools/mcp-templates-rag.ts"]}}'::jsonb,
  updated_at = NOW()
WHERE slug = 'ux_designer';

UPDATE role_configs
SET
  allowed_tools = (
    SELECT jsonb_agg(DISTINCT t)
      FROM jsonb_array_elements(allowed_tools || '["search_templates_rag"]'::jsonb) AS t
  ),
  mcp_servers = mcp_servers
    || '{"templates_rag": {"command": "bun", "args": ["run", "src/tools/mcp-templates-rag.ts"]}}'::jsonb,
  updated_at = NOW()
WHERE slug IN ('ui_designer', 'ui_designer_presentations');

UPDATE role_configs
SET
  allowed_tools = '["search_templates_rag"]'::jsonb,
  mcp_servers = '{"templates_rag": {"command": "bun", "args": ["run", "src/tools/mcp-templates-rag.ts"]}}'::jsonb,
  updated_at = NOW()
WHERE slug = 'content_strategy';
