
DROP INDEX IF EXISTS pipeline_configs_slug_idx;
DROP INDEX IF EXISTS role_configs_slug_idx;

INSERT INTO pipeline_configs (slug, name, phases) VALUES
  (
    'professional_lp',
    'Professional Landing Page',
    '[
      {"phase": "research",      "role": "researcher",    "dependsOn": []},
      {"phase": "ux_design",     "role": "ux_designer",   "dependsOn": ["research"]},
      {"phase": "copywriting",   "role": "copywriter",    "dependsOn": ["research"]},
      {"phase": "seo_analysis",  "role": "seo_specialist","dependsOn": ["research"]},
      {"phase": "ui_design",     "role": "ui_designer",   "dependsOn": ["ux_design", "copywriting", "seo_analysis"]},
      {"phase": "quality_check", "role": "quality_checker","dependsOn": ["ui_design"]},
      {"phase": "review",        "role": "marketer",      "dependsOn": ["quality_check"]}
    ]'::jsonb
  )
ON CONFLICT (slug) DO UPDATE SET
  phases     = EXCLUDED.phases,
  updated_at = NOW()
WHERE pipeline_configs.phases = '[
  {"phase": "research",      "role": "researcher",    "dependsOn": []},
  {"phase": "ux_design",     "role": "ux_designer",   "dependsOn": ["research"]},
  {"phase": "copywriting",   "role": "copywriter",    "dependsOn": ["research"]},
  {"phase": "seo_analysis",  "role": "seo_specialist","dependsOn": ["research"]},
  {"phase": "ui_design",     "role": "ui_designer",   "dependsOn": ["ux_design", "copywriting", "seo_analysis"]},
  {"phase": "review",        "role": "marketer",      "dependsOn": ["ui_design"]}
]'::jsonb;

INSERT INTO pipeline_configs (slug, name, phases) VALUES
  (
    'quality_checker',
    'Quality Checker',
    '[{"phase": "quality_check", "role": "quality_checker", "dependsOn": []}]'::jsonb
  )
ON CONFLICT (slug) DO NOTHING;

INSERT INTO role_configs (slug, display_name, model, effort, allowed_tools, mcp_servers) VALUES
  (
    'quality_checker',
    'Quality Checker',
    'claude-sonnet-4-6',
    'low',
    '["score_html"]'::jsonb,
    '{"quality": {"command": "bun", "args": ["run", "src/tools/mcp-quality.ts"]}}'::jsonb
  )
ON CONFLICT (slug) DO NOTHING;
