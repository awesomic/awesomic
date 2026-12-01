
INSERT INTO role_configs (slug, display_name, model, effort, allowed_tools, mcp_servers, prompt_text, max_tokens)
VALUES (
  'content_strategy',
  'Content Strategy',
  'claude-sonnet-4-6',
  'medium',
  '[]'::jsonb,
  '{}'::jsonb,
  NULL,
  6000
)
ON CONFLICT (slug) DO UPDATE
SET display_name = EXCLUDED.display_name,
    model = EXCLUDED.model,
    effort = EXCLUDED.effort,
    allowed_tools = EXCLUDED.allowed_tools,
    mcp_servers = EXCLUDED.mcp_servers,
    max_tokens = EXCLUDED.max_tokens,
    updated_at = NOW();

INSERT INTO role_configs (slug, display_name, model, effort, allowed_tools, mcp_servers, prompt_text, max_tokens)
VALUES (
  'style_planner',
  'Style Planner',
  'claude-opus-4-7',
  'medium',
  '[]'::jsonb,
  '{}'::jsonb,
  NULL,
  6000
)
ON CONFLICT (slug) DO NOTHING;

INSERT INTO role_configs (slug, display_name, model, effort, allowed_tools, mcp_servers, prompt_text, max_tokens)
VALUES (
  'quality_reviewer',
  'Quality Reviewer',
  'claude-sonnet-4-6',
  'low',
  '["score_html","read_file","score_clone_fidelity","report_quality_review","Read","screenshot_page","browse_url"]'::jsonb,
  '{}'::jsonb,
  NULL,
  4000
)
ON CONFLICT (slug) DO NOTHING;

DELETE FROM role_configs WHERE slug IN ('copywriter', 'seo_specialist');

UPDATE pipeline_configs
SET phases = '[
  { "phase": "research",          "role": "researcher",       "dependsOn": [] },
  { "phase": "ux_design",         "role": "ux_designer",      "dependsOn": ["research"] },
  { "phase": "content_strategy",  "role": "content_strategy", "dependsOn": ["research"] },
  { "phase": "style_planner",     "role": "style_planner",    "dependsOn": [] },
  { "phase": "ui_design",         "role": "ui_designer",      "dependsOn": ["research", "ux_design", "content_strategy", "style_planner"] },
  { "phase": "quality_review",    "role": "quality_reviewer", "dependsOn": ["ui_design"] }
]'::jsonb,
    updated_at = NOW()
WHERE slug = 'professional_lp';

UPDATE pipeline_configs
SET phases = '[
  { "phase": "research",         "role": "researcher",       "dependsOn": [] },
  { "phase": "content_strategy", "role": "content_strategy", "dependsOn": ["research"] },
  { "phase": "review",           "role": "marketer",         "dependsOn": ["content_strategy"] }
]'::jsonb,
    updated_at = NOW()
WHERE slug IN ('copywriter', 'seo_specialist');
