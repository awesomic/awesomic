
UPDATE pipeline_configs
SET phases = '[
  {"phase": "research",       "role": "researcher",       "dependsOn": []},
  {"phase": "ux_design",      "role": "ux_designer",      "dependsOn": ["research"]},
  {"phase": "copywriting",    "role": "copywriter",       "dependsOn": ["research"]},
  {"phase": "seo_analysis",   "role": "seo_specialist",   "dependsOn": ["research"]},
  {"phase": "ui_design",      "role": "ui_designer",      "dependsOn": ["ux_design", "copywriting", "seo_analysis"]},
  {"phase": "quality_review", "role": "quality_reviewer",  "dependsOn": ["ui_design"]}
]'::jsonb,
    updated_at = NOW()
WHERE slug = 'professional_lp';

UPDATE pipeline_configs
SET phases = '[
  {"phase": "ui_design",      "role": "ui_designer",      "dependsOn": []},
  {"phase": "quality_review", "role": "quality_reviewer",  "dependsOn": ["ui_design"]}
]'::jsonb,
    updated_at = NOW()
WHERE slug = 'professional_lp_revision';

INSERT INTO role_configs (slug, display_name, model, effort, allowed_tools, mcp_servers)
VALUES (
  'quality_reviewer',
  'Quality Reviewer',
  'claude-sonnet-4-6',
  'medium',
  '["score_html", "list_templates", "get_template", "search_templates"]'::jsonb,
  '{"quality": {"command": "bun", "args": ["run", "src/tools/mcp-quality.ts"]}, "templates": {"command": "bun", "args": ["run", "src/tools/mcp-templates.ts"]}}'::jsonb
)
ON CONFLICT (slug) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  model = EXCLUDED.model,
  effort = EXCLUDED.effort,
  allowed_tools = EXCLUDED.allowed_tools,
  mcp_servers = EXCLUDED.mcp_servers,
  updated_at = NOW();
