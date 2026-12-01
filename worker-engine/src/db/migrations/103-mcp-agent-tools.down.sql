
ALTER TABLE IF EXISTS mcp_servers DROP CONSTRAINT IF EXISTS mcp_servers_latest_version_fkey;

DROP TRIGGER IF EXISTS trg_mcp_bindings_cleanup_agent_messages ON agent_messages;
DROP TRIGGER IF EXISTS trg_mcp_bindings_cleanup_projects ON projects;
DROP TRIGGER IF EXISTS trg_mcp_bindings_cleanup_tasks ON tasks;
DROP FUNCTION IF EXISTS cleanup_mcp_bindings_for_deleted_scope();

DROP TABLE IF EXISTS mcp_oauth_states;
DROP TABLE IF EXISTS mcp_stats;
DROP TABLE IF EXISTS mcp_usage_events;
DROP TABLE IF EXISTS mcp_tool_permissions;
DROP TABLE IF EXISTS mcp_bindings;
DROP TABLE IF EXISTS mcp_installation_secrets;
DROP TABLE IF EXISTS mcp_installations;
DROP TABLE IF EXISTS mcp_server_versions;
DROP TABLE IF EXISTS mcp_servers;
