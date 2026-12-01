ALTER TABLE mcp_bindings DROP CONSTRAINT IF EXISTS mcp_bindings_scope_type_check;
ALTER TABLE mcp_bindings ADD CONSTRAINT mcp_bindings_scope_type_check
  CHECK (scope_type IN ('team', 'project', 'task', 'prompt', 'agent', 'user'));

CREATE OR REPLACE FUNCTION cleanup_mcp_bindings_for_deleted_scope()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_TABLE_NAME = 'tasks' THEN
    DELETE FROM mcp_bindings WHERE scope_type = 'task' AND scope_id = OLD.id;
  ELSIF TG_TABLE_NAME = 'projects' THEN
    DELETE FROM mcp_bindings WHERE scope_type = 'project' AND scope_id = OLD.id;
  ELSIF TG_TABLE_NAME = 'agent_messages' THEN
    DELETE FROM mcp_bindings WHERE scope_type = 'prompt' AND scope_id = OLD.id;
  ELSIF TG_TABLE_NAME = 'users' THEN
    DELETE FROM mcp_bindings WHERE scope_type = 'user' AND scope_id = OLD.id;
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_mcp_bindings_cleanup_users ON users;
CREATE TRIGGER trg_mcp_bindings_cleanup_users
  AFTER DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION cleanup_mcp_bindings_for_deleted_scope();
