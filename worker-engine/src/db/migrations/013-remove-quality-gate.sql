
UPDATE pipeline_configs
SET phases = '[
  {"phase": "research",      "role": "researcher",    "dependsOn": []},
  {"phase": "ux_design",     "role": "ux_designer",   "dependsOn": ["research"]},
  {"phase": "copywriting",   "role": "copywriter",    "dependsOn": ["research"]},
  {"phase": "seo_analysis",  "role": "seo_specialist","dependsOn": ["research"]},
  {"phase": "ui_design",     "role": "ui_designer",   "dependsOn": ["ux_design", "copywriting", "seo_analysis"]},
  {"phase": "review",        "role": "marketer",      "dependsOn": ["ui_design"]}
]'::jsonb,
    updated_at = NOW()
WHERE slug = 'professional_lp';
