UPDATE tasks SET archived_at = COALESCE(archived_at, NOW())
 WHERE kind = 'group_chat' AND project_id IS NULL AND archived_at IS NULL;

ALTER TABLE chat_messages DROP CONSTRAINT IF EXISTS chat_messages_system_event_check;
ALTER TABLE chat_messages ADD CONSTRAINT chat_messages_system_event_check CHECK (
  kind <> 'system' OR COALESCE(metadata->>'event','') IN ('created','joined','left','tracked')) NOT VALID;

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_kind_project_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_kind_project_check CHECK (
  (kind <> 'group_chat' OR project_id IS NOT NULL OR archived_at IS NOT NULL)
  AND (kind <> 'dm' OR project_id IS NULL)) NOT VALID;

CREATE OR REPLACE FUNCTION projects_archive_group_chats() RETURNS TRIGGER AS $$
BEGIN
  UPDATE tasks SET archived_at = COALESCE(archived_at, NOW())
   WHERE project_id = OLD.id AND kind = 'group_chat' AND archived_at IS NULL;
  RETURN OLD;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_projects_archive_group_chats ON projects;
CREATE TRIGGER trg_projects_archive_group_chats BEFORE DELETE ON projects
  FOR EACH ROW EXECUTE FUNCTION projects_archive_group_chats();
