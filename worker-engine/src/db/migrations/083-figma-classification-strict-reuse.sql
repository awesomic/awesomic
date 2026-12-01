
UPDATE project_file_semantics
   SET authority    = 'canonical',
       reuse_policy = 'strict_reuse',
       updated_at   = NOW()
 WHERE asset_class    = 'figma'
   AND authority      = 'reference_only'
   AND reuse_policy   = 'reference_only'
   AND classified_by  = 'heuristic';
