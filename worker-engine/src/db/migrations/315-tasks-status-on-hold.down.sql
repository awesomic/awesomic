UPDATE tasks SET status = 'draft', updated_at = now() WHERE status = 'on_hold';

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS chk_tasks_status;
ALTER TABLE tasks ADD CONSTRAINT chk_tasks_status CHECK (
  status IN (
    'draft', 'running', 'review', 'completed', 'failed',
    'waiting_selection', 'waiting_review', 'awaiting_direction'
  )
);
