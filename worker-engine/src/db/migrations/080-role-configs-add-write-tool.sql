
UPDATE role_configs
   SET allowed_tools = allowed_tools || '"Write"'::jsonb,
       updated_at    = NOW()
 WHERE slug IN ('ui_designer', 'ui_designer_presentations')
   AND NOT (allowed_tools ? 'Write');
