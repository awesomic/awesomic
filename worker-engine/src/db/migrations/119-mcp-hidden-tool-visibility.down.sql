
UPDATE mcp_servers
   SET visibility = 'public'
 WHERE slug = 'figma'
   AND visibility = 'hidden'
   AND owner_team_id IS NULL
   AND created_by IS NULL;

UPDATE mcp_servers
   SET visibility = 'private'
 WHERE visibility = 'hidden';

ALTER TABLE mcp_servers
  DROP CONSTRAINT IF EXISTS mcp_servers_visibility_check;

ALTER TABLE mcp_servers
  ADD CONSTRAINT mcp_servers_visibility_check
  CHECK (visibility IN ('private', 'team', 'public', 'community'));
