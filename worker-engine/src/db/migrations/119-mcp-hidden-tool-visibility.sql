
ALTER TABLE mcp_servers
  DROP CONSTRAINT IF EXISTS mcp_servers_visibility_check;

ALTER TABLE mcp_servers
  ADD CONSTRAINT mcp_servers_visibility_check
  CHECK (visibility IN ('private', 'team', 'public', 'community', 'hidden'));

UPDATE mcp_servers
   SET visibility = 'hidden'
 WHERE slug = 'figma'
   AND owner_team_id IS NULL
   AND created_by IS NULL;
