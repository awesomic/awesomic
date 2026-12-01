
UPDATE tasks
SET project_id = NULL
WHERE project_id IN (
  SELECT id
  FROM projects
  WHERE kind = 'inbox'
)
  AND (
    EXISTS (
      SELECT 1
      FROM project_messages pm
      WHERE pm.task_id = tasks.id
        AND pm.metadata->>'migration059Backfill' = 'true'
    )
    OR EXISTS (
      SELECT 1
      FROM runs r
      JOIN project_files pf ON pf.source_run_id = r.id
      WHERE r.task_id = tasks.id
        AND pf.kind = 'generated_artifact'
        AND pf.metadata->>'migration059Backfill' = 'true'
    )
);

DELETE FROM project_files
WHERE kind = 'generated_artifact'
  AND metadata->>'migration059Backfill' = 'true'
  AND current_version_id IS NULL;

DELETE FROM project_messages
WHERE metadata->>'migration059Backfill' = 'true';

UPDATE projects
SET name = 'Inbox',
    description = 'Tasks created before Projects. Move them into named projects when ready.'
WHERE kind = 'inbox'
  AND name = 'Default Project'
  AND description = 'Imported tasks and generations created before Projects.';
