
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS last_activity_at timestamptz(3);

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

CREATE OR REPLACE FUNCTION refresh_task_last_activity_at(p_task_id uuid)
RETURNS void
LANGUAGE sql
AS $$
  UPDATE tasks
     SET last_activity_at = task_derived_last_activity_at(p_task_id)
   WHERE id = (SELECT free.id FROM tasks free WHERE free.id = p_task_id FOR NO KEY UPDATE SKIP LOCKED)
     AND last_activity_at IS DISTINCT FROM task_derived_last_activity_at(p_task_id)
$$;

CREATE OR REPLACE FUNCTION bump_task_last_activity_at(p_task_id uuid, p_at timestamptz)
RETURNS void
LANGUAGE sql
AS $$
  UPDATE tasks
     SET last_activity_at = date_trunc('milliseconds', p_at)
   WHERE id = (SELECT free.id FROM tasks free WHERE free.id = p_task_id FOR NO KEY UPDATE SKIP LOCKED)
     AND last_activity_at < date_trunc('milliseconds', p_at)
$$;

CREATE OR REPLACE FUNCTION catch_up_task_last_activity_at(p_task_id uuid)
RETURNS void
LANGUAGE sql
AS $$
  UPDATE tasks t
     SET last_activity_at = live.at
    FROM (
      SELECT date_trunc('milliseconds', MAX(GREATEST(s.updated_at, s.last_message_at))) AS at
        FROM agent_sessions s
       WHERE s.task_id = p_task_id
         AND s.status <> 'archived'
    ) live
   WHERE t.id = p_task_id
     AND live.at IS NOT NULL
     AND t.last_activity_at < live.at
$$;

CREATE OR REPLACE FUNCTION tasks_touch_updated_and_activity()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.last_activity_at := GREATEST(NEW.last_activity_at, date_trunc('milliseconds', NEW.updated_at));
    RETURN NEW;
  END IF;
  IF NEW.last_activity_at IS DISTINCT FROM OLD.last_activity_at
     AND (to_jsonb(NEW) - 'last_activity_at') = (to_jsonb(OLD) - 'last_activity_at') THEN
    RETURN NEW;
  END IF;
  NEW.updated_at := NOW();
  NEW.last_activity_at := GREATEST(NEW.last_activity_at, date_trunc('milliseconds', NEW.updated_at));
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_tasks_updated_at ON tasks;
CREATE TRIGGER trg_tasks_updated_at
BEFORE INSERT OR UPDATE ON tasks
FOR EACH ROW EXECUTE FUNCTION tasks_touch_updated_and_activity();

CREATE OR REPLACE FUNCTION agent_sessions_task_last_activity()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.task_id IS DISTINCT FROM OLD.task_id THEN
    PERFORM refresh_task_last_activity_at(OLD.task_id);
  END IF;
  IF NEW.status = 'archived' THEN
    IF TG_OP = 'UPDATE' AND OLD.status IS DISTINCT FROM 'archived' THEN
      PERFORM refresh_task_last_activity_at(NEW.task_id);
    END IF;
    RETURN NULL;
  END IF;
  PERFORM bump_task_last_activity_at(NEW.task_id, GREATEST(NEW.updated_at, NEW.last_message_at));
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_agent_sessions_task_last_activity ON agent_sessions;
CREATE TRIGGER trg_agent_sessions_task_last_activity
AFTER INSERT OR UPDATE ON agent_sessions
FOR EACH ROW EXECUTE FUNCTION agent_sessions_task_last_activity();

CREATE OR REPLACE FUNCTION task_messages_task_last_activity()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM bump_task_last_activity_at(NEW.task_id, NEW.created_at);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_task_messages_task_last_activity ON task_messages;
CREATE TRIGGER trg_task_messages_task_last_activity
AFTER INSERT OR UPDATE OF created_at ON task_messages
FOR EACH ROW EXECUTE FUNCTION task_messages_task_last_activity();

CREATE OR REPLACE FUNCTION runs_task_last_activity()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM bump_task_last_activity_at(NEW.task_id, GREATEST(NEW.updated_at, NEW.ended_at, NEW.started_at));
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_runs_task_last_activity ON runs;
CREATE TRIGGER trg_runs_task_last_activity
AFTER INSERT OR UPDATE ON runs
FOR EACH ROW EXECUTE FUNCTION runs_task_last_activity();

CREATE OR REPLACE FUNCTION refresh_deleted_rows_task_last_activity()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM refresh_task_last_activity_at(task_id)
     FROM (SELECT DISTINCT task_id FROM deleted_rows WHERE task_id IS NOT NULL) affected;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_agent_sessions_delete_task_last_activity ON agent_sessions;
CREATE TRIGGER trg_agent_sessions_delete_task_last_activity
AFTER DELETE ON agent_sessions
REFERENCING OLD TABLE AS deleted_rows
FOR EACH STATEMENT EXECUTE FUNCTION refresh_deleted_rows_task_last_activity();

DROP TRIGGER IF EXISTS trg_task_messages_delete_task_last_activity ON task_messages;
CREATE TRIGGER trg_task_messages_delete_task_last_activity
AFTER DELETE ON task_messages
REFERENCING OLD TABLE AS deleted_rows
FOR EACH STATEMENT EXECUTE FUNCTION refresh_deleted_rows_task_last_activity();

DROP TRIGGER IF EXISTS trg_runs_delete_task_last_activity ON runs;
CREATE TRIGGER trg_runs_delete_task_last_activity
AFTER DELETE ON runs
REFERENCING OLD TABLE AS deleted_rows
FOR EACH STATEMENT EXECUTE FUNCTION refresh_deleted_rows_task_last_activity();

UPDATE tasks
   SET last_activity_at = task_derived_last_activity_at(id)
 WHERE last_activity_at IS NULL;

ALTER TABLE tasks ALTER COLUMN last_activity_at SET NOT NULL;

CREATE INDEX IF NOT EXISTS tasks_team_last_activity_idx
  ON tasks (team_id, last_activity_at DESC, id DESC)
  WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS tasks_creator_last_activity_idx
  ON tasks (created_by, last_activity_at DESC, id DESC)
  WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS tasks_project_creator_last_activity_idx
  ON tasks (project_id, created_by, last_activity_at DESC, id DESC);
