
UPDATE role_configs
SET allowed_tools = '[]'::jsonb,
    mcp_servers   = '{}'::jsonb,
    max_tokens    = 2000,
    updated_at    = NOW()
WHERE slug = 'ux_designer';
