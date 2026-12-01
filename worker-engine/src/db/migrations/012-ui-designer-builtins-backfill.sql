
UPDATE role_configs
SET
  allowed_tools = '[
    "list_templates",
    "get_template",
    "search_templates",
    "generate_image",
    "edit_image",
    "generate_video",
    "deploy_preview",
    "get_deploy_status",
    "Write",
    "Read",
    "Bash",
    "Glob"
  ]'::jsonb,
  updated_at = NOW()
WHERE slug = 'ui_designer'
  AND allowed_tools = '[
    "list_templates",
    "get_template",
    "search_templates",
    "generate_image",
    "edit_image",
    "generate_video",
    "deploy_preview",
    "get_deploy_status"
  ]'::jsonb;
