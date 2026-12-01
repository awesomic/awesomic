
INSERT INTO role_configs (slug, display_name, model, effort, allowed_tools, mcp_servers, prompt_text)
VALUES (
  'deck_shell',
  'Deck Shell Designer',
  'claude-opus-4-7',
  'medium',
  '["Read", "Write", "list_project_files", "read_project_file", "fetch_link", "get_design_md"]'::jsonb,
  '{"project_files": {"command": "bun", "args": ["run", "src/tools/mcp-project-files.ts"]}}'::jsonb,
  NULL
)
ON CONFLICT (slug) DO UPDATE SET
  display_name  = EXCLUDED.display_name,
  model         = EXCLUDED.model,
  effort        = EXCLUDED.effort,
  allowed_tools = EXCLUDED.allowed_tools,
  mcp_servers   = EXCLUDED.mcp_servers,
  prompt_text   = role_configs.prompt_text,
  updated_at    = NOW();
