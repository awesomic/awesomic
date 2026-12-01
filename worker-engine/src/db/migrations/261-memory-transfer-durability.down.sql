DROP TRIGGER IF EXISTS memory_transfer_source_terminal_purge ON tasks;
DROP FUNCTION IF EXISTS purge_settled_memory_transfer_source();
DROP TABLE IF EXISTS memory_transfer_outbox;
ALTER TABLE project_creation_provenance DROP CONSTRAINT IF EXISTS project_creation_provenance_pkey;
ALTER TABLE project_creation_provenance DROP COLUMN IF EXISTS id;
ALTER TABLE project_creation_provenance ADD PRIMARY KEY (project_id);
DROP INDEX IF EXISTS memory_transfer_actions_submission_key;
ALTER TABLE memory_transfer_actions ADD CONSTRAINT memory_transfer_actions_user_id_team_id_source_message_key_key
  UNIQUE (user_id, team_id, source_message_key);
ALTER TABLE memory_transfer_actions ALTER COLUMN external_content SET NOT NULL;
ALTER TABLE memory_transfer_actions
  DROP COLUMN IF EXISTS completed_at,
  DROP COLUMN IF EXISTS include_projects,
  DROP COLUMN IF EXISTS session_id,
  DROP COLUMN IF EXISTS task_id,
  DROP COLUMN IF EXISTS project_id;
