DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM tasks WHERE kind <> 'agent') THEN
    RAISE EXCEPTION '391 down: % dm/group/thread rows exist; archive or delete them deliberately first',
      (SELECT count(*) FROM tasks WHERE kind <> 'agent');
  END IF;
END $$;
CREATE OR REPLACE FUNCTION task_derived_last_activity_at(p_task_id uuid)
RETURNS timestamptz
LANGUAGE sql
STABLE
AS $$
  SELECT date_trunc('milliseconds', GREATEST(
    t.updated_at,
    (SELECT MAX(tm.created_at) FROM task_messages tm WHERE tm.task_id = t.id),
    (SELECT MAX(GREATEST(r.updated_at, r.ended_at, r.started_at)) FROM runs r WHERE r.task_id = t.id),
    (SELECT MAX(GREATEST(
              s.updated_at,
              s.last_message_at,
              (SELECT am.created_at
                 FROM agent_messages am
                WHERE am.session_id = s.id
                ORDER BY am.created_at DESC
                LIMIT 1)
            ))
       FROM agent_sessions s
      WHERE s.task_id = t.id
        AND s.status <> 'archived')
  ))
  FROM tasks t
  WHERE t.id = p_task_id
$$;
DROP TRIGGER IF EXISTS trg_projects_archive_group_chats ON projects;
DROP FUNCTION IF EXISTS projects_archive_group_chats();
DROP TRIGGER IF EXISTS trg_users_detach_chat_messages ON users;
DROP FUNCTION IF EXISTS users_detach_chat_messages();
DROP TRIGGER IF EXISTS trg_task_members_member_line ON task_members;
DROP FUNCTION IF EXISTS task_members_member_line();
DROP TRIGGER IF EXISTS trg_chat_messages_after_insert ON chat_messages;
DROP FUNCTION IF EXISTS chat_messages_after_insert();
DROP TRIGGER IF EXISTS trg_chat_messages_before_insert ON chat_messages;
DROP FUNCTION IF EXISTS chat_messages_before_insert();
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_root_message_fk;
DROP TABLE IF EXISTS chat_messages;
DROP TABLE IF EXISTS task_members;
DROP INDEX IF EXISTS idx_tasks_root_message;
DROP INDEX IF EXISTS idx_tasks_parent;
DROP INDEX IF EXISTS uq_tasks_thread_per_root;
DROP INDEX IF EXISTS uq_tasks_dm_key;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_group_title_check;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_kind_project_check;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_dm_key_check;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_thread_shape_check;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_parent_task_fk;
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_kind_check;
ALTER TABLE tasks DROP COLUMN IF EXISTS dm_key;
ALTER TABLE tasks DROP COLUMN IF EXISTS root_message_id;
ALTER TABLE tasks DROP COLUMN IF EXISTS parent_task_id;
ALTER TABLE tasks DROP COLUMN IF EXISTS kind;
