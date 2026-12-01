
INSERT INTO role_configs (slug, display_name, model, effort, allowed_tools, mcp_servers, prompt_text)
VALUES
  (
    'researcher',
    'Researcher',
    'claude-sonnet-4-6',
    'medium',
    '["browse_url","WebSearch","WebFetch","Write"]'::jsonb,
    '{
      "browser": { "command": "bun", "args": ["run", "src/tools/mcp-browser.ts"] }
    }'::jsonb,
    NULL
  ),
  (
    'ui_designer',
    'UI Designer',
    'claude-opus-4-7',
    'medium',
    '["generate_image","generate_video","Read","deploy_preview","screenshot_page"]'::jsonb,
    '{
      "imagegen": { "command": "bun", "args": ["run", "src/tools/mcp-imagegen.ts"] },
      "deploy": { "command": "bun", "args": ["run", "src/tools/mcp-deploy.ts"] },
      "browser": { "command": "bun", "args": ["run", "src/tools/mcp-browser.ts"] }
    }'::jsonb,
    NULL
  ),
  (
    'ui_designer_presentations',
    'UI Designer Presentations',
    'claude-sonnet-4-6',
    'medium',
    '["generate_image","Read","deploy_preview","screenshot_page"]'::jsonb,
    '{
      "imagegen": { "command": "bun", "args": ["run", "src/tools/mcp-imagegen.ts"] },
      "deploy": { "command": "bun", "args": ["run", "src/tools/mcp-deploy.ts"] },
      "browser": { "command": "bun", "args": ["run", "src/tools/mcp-browser.ts"] }
    }'::jsonb,
    NULL
  ),
  (
    'quality_checker',
    'Quality Checker',
    'claude-sonnet-4-6',
    'low',
    '["score_html","read_file","score_clone_fidelity","screenshot_page","browse_url"]'::jsonb,
    '{
      "quality": { "command": "bun", "args": ["run", "src/tools/mcp-quality.ts"] },
      "browser": { "command": "bun", "args": ["run", "src/tools/mcp-browser.ts"] }
    }'::jsonb,
    NULL
  ),
  (
    'quality_reviewer',
    'Quality Reviewer',
    'claude-sonnet-4-6',
    'low',
    '["score_html","read_file","score_clone_fidelity","report_quality_review","Read","screenshot_page","browse_url"]'::jsonb,
    '{
      "quality": { "command": "bun", "args": ["run", "src/tools/mcp-quality.ts"] },
      "browser": { "command": "bun", "args": ["run", "src/tools/mcp-browser.ts"] }
    }'::jsonb,
    NULL
  )
ON CONFLICT (slug) DO UPDATE
SET display_name = EXCLUDED.display_name,
    model = EXCLUDED.model,
    effort = EXCLUDED.effort,
    allowed_tools = EXCLUDED.allowed_tools,
    mcp_servers = EXCLUDED.mcp_servers,
    updated_at = NOW();
