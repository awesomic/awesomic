BEGIN;

INSERT INTO task_messages (task_id, role, content, message_type, created_at)
SELECT t.id, 'user', t.brief, 'text', t.created_at
FROM tasks t
WHERE t.brief <> ''
  AND NOT EXISTS (
    SELECT 1 FROM task_messages tm
    WHERE tm.task_id = t.id AND tm.role = 'user' AND tm.message_type = 'text'
  );

DELETE FROM tasks t
WHERE t.status = 'draft'
  AND t.brief = ''
  AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.task_id = t.id)
  AND NOT EXISTS (SELECT 1 FROM task_messages m WHERE m.task_id = t.id);

ALTER TABLE tasks ALTER COLUMN title DROP NOT NULL;

UPDATE tasks SET title = NULL
WHERE title IN ('New Task', 'New task', 'Auto-created task');

ALTER TABLE tasks DROP COLUMN brief;

COMMIT;
