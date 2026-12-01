
UPDATE pipeline_configs
SET
  phases = '[
    {"phase": "research",            "role": "researcher",          "dependsOn": []},
    {"phase": "template_match",      "role": "orchestrator",        "dependsOn": ["research"]},
    {"phase": "design_direction",    "role": "design_director",     "dependsOn": ["research", "template_match"]},
    {"phase": "ux_design",           "role": "ux_designer",         "dependsOn": ["design_direction", "template_match"]},
    {"phase": "content_strategy",    "role": "content_strategy",    "dependsOn": ["design_direction", "template_match"]},
    {"phase": "style_planner",       "role": "style_planner",       "dependsOn": ["design_direction", "template_match"]},
    {"phase": "ui_design",           "role": "ui_designer",         "dependsOn": ["research", "ux_design", "content_strategy", "style_planner", "design_direction", "template_match"]},
    {"phase": "customize_template",  "role": "template_customizer", "dependsOn": ["template_match"]},
    {"phase": "quality_review",      "role": "quality_reviewer",    "dependsOn": ["ui_design", "customize_template"]}
  ]'::jsonb,
  updated_at = NOW()
WHERE slug = 'professional_lp';
