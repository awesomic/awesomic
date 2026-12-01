
CREATE TABLE IF NOT EXISTS pipeline_configs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        TEXT UNIQUE NOT NULL,
  name        TEXT NOT NULL,
  phases      JSONB NOT NULL,
  is_active   BOOLEAN DEFAULT true,
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  updated_at  TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS role_configs (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug           TEXT UNIQUE NOT NULL,
  display_name   TEXT NOT NULL,
  model          TEXT NOT NULL DEFAULT 'claude-opus-4-7',
  effort         TEXT NOT NULL DEFAULT 'medium',
  allowed_tools  JSONB NOT NULL DEFAULT '[]',
  mcp_servers    JSONB NOT NULL DEFAULT '{}',
  prompt_text    TEXT,
  updated_at     TIMESTAMPTZ DEFAULT NOW()
);


INSERT INTO pipeline_configs (slug, name, phases) VALUES
  (
    'researcher',
    'Researcher',
    '[
      {"phase": "research", "role": "researcher", "dependsOn": []}
    ]'::jsonb
  ),
  (
    'ux_designer',
    'UX Designer',
    '[
      {"phase": "research",   "role": "researcher",  "dependsOn": []},
      {"phase": "ux_design",  "role": "ux_designer", "dependsOn": ["research"]},
      {"phase": "review",     "role": "marketer",    "dependsOn": ["ux_design"]}
    ]'::jsonb
  ),
  (
    'ui_designer',
    'UI Designer',
    '[
      {"phase": "research",   "role": "researcher",  "dependsOn": []},
      {"phase": "ui_design",  "role": "ui_designer", "dependsOn": ["research"]},
      {"phase": "review",     "role": "marketer",    "dependsOn": ["ui_design"]}
    ]'::jsonb
  ),
  (
    'copywriter',
    'Copywriter',
    '[
      {"phase": "research",    "role": "researcher", "dependsOn": []},
      {"phase": "copywriting", "role": "copywriter", "dependsOn": ["research"]},
      {"phase": "review",      "role": "marketer",   "dependsOn": ["copywriting"]}
    ]'::jsonb
  ),
  (
    'seo_specialist',
    'SEO Specialist',
    '[
      {"phase": "research",      "role": "researcher",    "dependsOn": []},
      {"phase": "seo_analysis",  "role": "seo_specialist","dependsOn": ["research"]},
      {"phase": "review",        "role": "marketer",      "dependsOn": ["seo_analysis"]}
    ]'::jsonb
  ),
  (
    'marketer',
    'Marketer',
    '[
      {"phase": "review", "role": "marketer", "dependsOn": []}
    ]'::jsonb
  ),
  (
    'graphic_designer',
    'Graphic Designer',
    '[
      {"phase": "research",      "role": "researcher",       "dependsOn": []},
      {"phase": "illustration",  "role": "graphic_designer", "dependsOn": ["research"]},
      {"phase": "review",        "role": "marketer",         "dependsOn": ["illustration"]}
    ]'::jsonb
  ),
  (
    'motion_designer',
    'Motion Designer',
    '[
      {"phase": "research",      "role": "researcher",     "dependsOn": []},
      {"phase": "motion_design", "role": "motion_designer","dependsOn": ["research"]},
      {"phase": "review",        "role": "marketer",       "dependsOn": ["motion_design"]}
    ]'::jsonb
  ),
  (
    'professional_lp',
    'Professional Landing Page',
    '[
      {"phase": "research",      "role": "researcher",    "dependsOn": []},
      {"phase": "ux_design",     "role": "ux_designer",   "dependsOn": ["research"]},
      {"phase": "copywriting",   "role": "copywriter",    "dependsOn": ["research"]},
      {"phase": "seo_analysis",  "role": "seo_specialist","dependsOn": ["research"]},
      {"phase": "ui_design",     "role": "ui_designer",    "dependsOn": ["ux_design", "copywriting", "seo_analysis"]},
      {"phase": "quality_check", "role": "quality_checker","dependsOn": ["ui_design"]},
      {"phase": "review",        "role": "marketer",       "dependsOn": ["quality_check"]}
    ]'::jsonb
  ),
  (
    'professional_lp_revision',
    'Professional Landing Page (Revision)',
    '[
      {"phase": "ui_design", "role": "ui_designer", "dependsOn": []},
      {"phase": "review",    "role": "marketer",    "dependsOn": ["ui_design"]}
    ]'::jsonb
  )
  ,
  (
    'quality_checker',
    'Quality Checker',
    '[{"phase": "quality_check", "role": "quality_checker", "dependsOn": []}]'::jsonb
  )
ON CONFLICT (slug) DO UPDATE SET
  name       = EXCLUDED.name,
  phases     = EXCLUDED.phases,
  updated_at = NOW();


INSERT INTO role_configs (slug, display_name, model, effort, allowed_tools, mcp_servers, prompt_text) VALUES
  (
    'researcher',
    'Researcher',
    'claude-sonnet-4-6',
    'medium',
    '["list_templates", "get_template", "search_templates"]'::jsonb,
    '{"templates": {"command": "bun", "args": ["run", "src/tools/mcp-templates.ts"]}}'::jsonb,
    NULL
  ),
  (
    'ux_designer',
    'UX Designer',
    'claude-sonnet-4-6',
    'medium',
    '["list_templates", "get_template", "search_templates"]'::jsonb,
    '{"templates": {"command": "bun", "args": ["run", "src/tools/mcp-templates.ts"]}}'::jsonb,
    NULL
  ),
  (
    'ui_designer',
    'UI Designer',
    'claude-opus-4-7',
    'high',
    '["list_templates", "get_template", "search_templates", "generate_image", "edit_image", "generate_video", "deploy_preview", "get_deploy_status", "Write", "Read", "Bash", "Glob"]'::jsonb,
    '{
      "templates": {"command": "bun", "args": ["run", "src/tools/mcp-templates.ts"]},
      "deploy":    {"command": "bun", "args": ["run", "src/tools/mcp-deploy.ts"]},
      "imagegen":  {"command": "bun", "args": ["run", "src/tools/mcp-imagegen.ts"]}
    }'::jsonb,
    NULL
  ),
  (
    'copywriter',
    'Copywriter',
    'claude-sonnet-4-6',
    'medium',
    '[]'::jsonb,
    '{}'::jsonb,
    NULL
  ),
  (
    'seo_specialist',
    'SEO Specialist',
    'claude-sonnet-4-6',
    'medium',
    '[]'::jsonb,
    '{}'::jsonb,
    NULL
  ),
  (
    'marketer',
    'Marketer',
    'claude-sonnet-4-6',
    'low',
    '["list_templates", "get_template", "search_templates"]'::jsonb,
    '{"templates": {"command": "bun", "args": ["run", "src/tools/mcp-templates.ts"]}}'::jsonb,
    NULL
  ),
  (
    'graphic_designer',
    'Graphic Designer',
    'claude-opus-4-7',
    'medium',
    '["generate_image", "edit_image"]'::jsonb,
    '{"imagegen": {"command": "bun", "args": ["run", "src/tools/mcp-imagegen.ts"]}}'::jsonb,
    NULL
  ),
  (
    'motion_designer',
    'Motion Designer',
    'claude-opus-4-7',
    'medium',
    '["generate_image", "generate_video"]'::jsonb,
    '{"imagegen": {"command": "bun", "args": ["run", "src/tools/mcp-imagegen.ts"]}}'::jsonb,
    NULL
  )
  ,
  (
    'quality_checker',
    'Quality Checker',
    'claude-sonnet-4-6',
    'low',
    '["score_html"]'::jsonb,
    '{"quality": {"command": "bun", "args": ["run", "src/tools/mcp-quality.ts"]}}'::jsonb,
    NULL
  )
ON CONFLICT (slug) DO UPDATE SET
  display_name  = EXCLUDED.display_name,
  model         = EXCLUDED.model,
  effort        = EXCLUDED.effort,
  allowed_tools = EXCLUDED.allowed_tools,
  mcp_servers   = EXCLUDED.mcp_servers,
  prompt_text   = CASE
                    WHEN EXCLUDED.prompt_text IS NOT NULL THEN EXCLUDED.prompt_text
                    ELSE role_configs.prompt_text
                  END,
  updated_at    = NOW();
