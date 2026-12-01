
UPDATE pipeline_configs
SET
  phases = '[
    {"phase": "research",          "role": "researcher",       "dependsOn": []},
    {"phase": "design_direction",  "role": "design_director",  "dependsOn": ["research"]},
    {"phase": "ux_design",         "role": "ux_designer",      "dependsOn": ["design_direction"]},
    {"phase": "content_strategy",  "role": "content_strategy", "dependsOn": ["design_direction"]},
    {"phase": "style_planner",     "role": "style_planner",    "dependsOn": ["design_direction"]},
    {"phase": "ui_design",         "role": "ui_designer",      "dependsOn": ["research", "ux_design", "content_strategy", "style_planner", "design_direction"]},
    {"phase": "quality_review",    "role": "quality_reviewer", "dependsOn": ["ui_design"]}
  ]'::jsonb,
  updated_at = NOW()
WHERE slug = 'professional_lp';
