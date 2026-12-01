DROP TRIGGER IF EXISTS trg_agent_sessions_task_last_activity ON agent_sessions;
DROP TRIGGER IF EXISTS trg_agent_sessions_delete_task_last_activity ON agent_sessions;
DROP TRIGGER IF EXISTS trg_task_messages_task_last_activity ON task_messages;
DROP TRIGGER IF EXISTS trg_task_messages_delete_task_last_activity ON task_messages;
DROP TRIGGER IF EXISTS trg_runs_task_last_activity ON runs;
DROP TRIGGER IF EXISTS trg_runs_delete_task_last_activity ON runs;

DROP TRIGGER IF EXISTS trg_tasks_updated_at ON tasks;
CREATE TRIGGER trg_tasks_updated_at BEFORE UPDATE ON tasks
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

DROP FUNCTION IF EXISTS agent_sessions_task_last_activity();
DROP FUNCTION IF EXISTS task_messages_task_last_activity();
DROP FUNCTION IF EXISTS runs_task_last_activity();
DROP FUNCTION IF EXISTS refresh_deleted_rows_task_last_activity();
DROP FUNCTION IF EXISTS tasks_touch_updated_and_activity();
DROP FUNCTION IF EXISTS catch_up_task_last_activity_at(uuid);
DROP FUNCTION IF EXISTS bump_task_last_activity_at(uuid, timestamptz);
DROP FUNCTION IF EXISTS refresh_task_last_activity_at(uuid);
DROP FUNCTION IF EXISTS task_derived_last_activity_at(uuid);

DROP INDEX IF EXISTS tasks_team_last_activity_idx;
DROP INDEX IF EXISTS tasks_creator_last_activity_idx;
DROP INDEX IF EXISTS tasks_project_creator_last_activity_idx;

ALTER TABLE tasks DROP COLUMN IF EXISTS last_activity_at;

DELETE FROM _migrations WHERE name = '322-tasks-last-activity-at.sql';
