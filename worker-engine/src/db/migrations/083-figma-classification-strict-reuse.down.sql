
UPDATE project_file_semantics
   SET authority    = 'reference_only',
       reuse_policy = 'reference_only',
       updated_at   = NOW()
 WHERE asset_class    = 'figma'
   AND authority      = 'canonical'
   AND reuse_policy   = 'strict_reuse'
   AND classified_by  = 'heuristic';
