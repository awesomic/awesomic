
UPDATE mcp_servers
   SET latest_version_id = NULL
 WHERE latest_version_id IN (
   SELECT id
     FROM mcp_server_versions
    WHERE content_digest LIKE 'seed:%'
 );

DELETE FROM mcp_server_versions
 WHERE content_digest LIKE 'seed:%';
