
UPDATE skills
   SET description = replace(description, 'Awesomic Studio', 'Somic'),
       license     = replace(license, 'Awesomic Studio', 'Somic')
 WHERE owner_team_id IS NULL AND created_by IS NULL
   AND (description LIKE '%Awesomic Studio%' OR license LIKE '%Awesomic Studio%');

UPDATE mcp_servers
   SET description = replace(description, 'Awesomic Studio', 'Somic')
 WHERE owner_team_id IS NULL AND created_by IS NULL
   AND description LIKE '%Awesomic Studio%';

UPDATE mcp_server_versions msv
   SET registry_metadata = replace(msv.registry_metadata::text, 'Awesomic Studio', 'Somic')::jsonb
  FROM mcp_servers ms
 WHERE msv.server_id = ms.id
   AND ms.owner_team_id IS NULL AND ms.created_by IS NULL
   AND msv.registry_metadata::text LIKE '%Awesomic Studio%';
