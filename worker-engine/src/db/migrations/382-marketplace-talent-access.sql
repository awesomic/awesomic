
ALTER TABLE marketplace_tasks
  ADD COLUMN IF NOT EXISTS primary_talent_user_id UUID NULL REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_marketplace_tasks_primary_talent
  ON marketplace_tasks (primary_talent_user_id) WHERE primary_talent_user_id IS NOT NULL;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS marketplace_task_id BIGINT NULL
  REFERENCES marketplace_tasks(marketplace_task_id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_marketplace_task
  ON tasks (marketplace_task_id) WHERE marketplace_task_id IS NOT NULL;
ALTER TABLE marketplace_webhook_events DROP CONSTRAINT IF EXISTS marketplace_webhook_events_event_check;
ALTER TABLE marketplace_webhook_events ADD CONSTRAINT marketplace_webhook_events_event_check
  CHECK (event IN ('task.updated','task.status_changed','timeline.changed','timeline.read','task.assignment_changed')) NOT VALID;
CREATE OR REPLACE FUNCTION talent_chat_team_id(project UUID, creator UUID) RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(u.team_id, (SELECT m.team_id FROM memberships m WHERE m.user_id = u.id
                               ORDER BY m.created_at ASC LIMIT 1))
    FROM users u
   WHERE u.id = creator
     AND EXISTS (SELECT 1 FROM marketplace_tasks mt JOIN tasks ht ON ht.id = mt.task_id
                  WHERE mt.primary_talent_user_id = creator AND ht.project_id = project)
     AND NOT EXISTS (SELECT 1 FROM projects p JOIN memberships pm ON pm.team_id = p.team_id
                      WHERE p.id = project AND pm.user_id = creator)
$$;
CREATE OR REPLACE FUNCTION tasks_mark_marketplace_task() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  talent_team UUID;
BEGIN
  IF NEW.project_id IS NOT NULL AND NEW.created_by IS NOT NULL
     AND NEW.marketplace_task_id IS NULL AND NEW.source = 'agent' THEN
    SELECT mt.marketplace_task_id INTO NEW.marketplace_task_id
      FROM marketplace_tasks mt JOIN tasks ht ON ht.id = mt.task_id
     WHERE mt.primary_talent_user_id = NEW.created_by AND ht.project_id = NEW.project_id
     ORDER BY mt.synced_at DESC, mt.marketplace_task_id DESC LIMIT 1;
    IF NEW.marketplace_task_id IS NOT NULL THEN
      talent_team := talent_chat_team_id(NEW.project_id, NEW.created_by);
      IF talent_team IS NOT NULL THEN
        NEW.team_id := talent_team;
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_tasks_mark_marketplace_task ON tasks;
CREATE TRIGGER trg_tasks_mark_marketplace_task BEFORE INSERT ON tasks
  FOR EACH ROW EXECUTE FUNCTION tasks_mark_marketplace_task();
