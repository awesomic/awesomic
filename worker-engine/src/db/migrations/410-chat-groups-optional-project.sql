UPDATE tasks t SET team_id = p.team_id
  FROM projects p
 WHERE t.kind = 'group_chat' AND t.team_id IS NULL AND p.id = t.project_id;

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_kind_project_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_kind_project_check CHECK (kind <> 'dm' OR project_id IS NULL) NOT VALID;

DROP TRIGGER IF EXISTS trg_projects_archive_group_chats ON projects;
DROP FUNCTION IF EXISTS projects_archive_group_chats();

ALTER TABLE chat_messages DROP CONSTRAINT IF EXISTS chat_messages_system_event_check;
ALTER TABLE chat_messages ADD CONSTRAINT chat_messages_system_event_check CHECK (
  kind <> 'system' OR COALESCE(metadata->>'event','') IN
    ('created','joined','left','tracked','project_connected','project_disconnected')) NOT VALID;

UPDATE chat_messages m
   SET metadata = jsonb_set(m.metadata, '{attachments}', (
         SELECT jsonb_agg(CASE WHEN jsonb_typeof(a.item) = 'object' AND NOT a.item ? 'project_id'
                               THEN a.item || jsonb_build_object('project_id', t.project_id::text)
                               ELSE a.item END ORDER BY a.ord)
           FROM jsonb_array_elements(m.metadata->'attachments') WITH ORDINALITY a(item, ord)))
  FROM tasks t
 WHERE t.id = m.task_id AND t.kind IN ('group_chat','thread') AND t.project_id IS NOT NULL
   AND jsonb_typeof(m.metadata->'attachments') = 'array'
   AND jsonb_array_length(m.metadata->'attachments') > 0;
