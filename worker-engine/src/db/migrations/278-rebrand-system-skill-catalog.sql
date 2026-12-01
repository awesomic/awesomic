UPDATE skills
SET description = replace(description, 'Awesomic Studio', 'Awesomic'),
    long_description = replace(long_description, 'Awesomic Studio', 'Awesomic'),
    license = replace(license, 'Awesomic Studio', 'Awesomic')
WHERE source_kind = 'system'
  AND owner_team_id IS NULL
  AND created_by IS NULL
  AND (
    description LIKE '%Awesomic Studio%'
    OR long_description LIKE '%Awesomic Studio%'
    OR license LIKE '%Awesomic Studio%'
  );
