
UPDATE role_configs
   SET allowed_tools = (
         SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb)
           FROM jsonb_array_elements(allowed_tools) AS elem
          WHERE elem <> '"Write"'::jsonb
       ),
       updated_at = NOW()
 WHERE slug IN ('ui_designer', 'ui_designer_presentations')
   AND (allowed_tools ? 'Write');
