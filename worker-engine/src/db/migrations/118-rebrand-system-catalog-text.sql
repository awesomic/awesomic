
UPDATE skills
   SET description = replace(description, 'Somic', 'Awesomic Studio'),
       license     = replace(license, 'Somic', 'Awesomic Studio')
 WHERE owner_team_id IS NULL AND created_by IS NULL
   AND (description LIKE '%Somic%' OR license LIKE '%Somic%');

UPDATE mcp_servers
   SET description = replace(description, 'Somic', 'Awesomic Studio')
 WHERE owner_team_id IS NULL AND created_by IS NULL
   AND description LIKE '%Somic%';

UPDATE mcp_server_versions msv
   SET registry_metadata = replace(msv.registry_metadata::text, 'Somic', 'Awesomic Studio')::jsonb
  FROM mcp_servers ms
 WHERE msv.server_id = ms.id
   AND ms.owner_team_id IS NULL AND ms.created_by IS NULL
   AND msv.registry_metadata::text LIKE '%Somic%';
