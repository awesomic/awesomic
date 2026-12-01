DROP TRIGGER IF EXISTS trg_tasks_mark_marketplace_task ON tasks;
DROP FUNCTION IF EXISTS tasks_mark_marketplace_task();
DROP FUNCTION IF EXISTS talent_chat_team_id(UUID, UUID);
DELETE FROM marketplace_webhook_events WHERE event = 'task.assignment_changed';
ALTER TABLE marketplace_webhook_events DROP CONSTRAINT IF EXISTS marketplace_webhook_events_event_check;
ALTER TABLE marketplace_webhook_events ADD CONSTRAINT marketplace_webhook_events_event_check
  CHECK (event IN ('task.updated', 'task.status_changed', 'timeline.changed', 'timeline.read')) NOT VALID;
DROP INDEX IF EXISTS idx_tasks_marketplace_task;
DROP INDEX IF EXISTS idx_marketplace_tasks_primary_talent;
ALTER TABLE tasks DROP COLUMN IF EXISTS marketplace_task_id;
ALTER TABLE marketplace_tasks DROP COLUMN IF EXISTS primary_talent_user_id;
