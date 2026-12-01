ALTER TABLE memory_transfer_actions
  ADD COLUMN project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  ADD COLUMN task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
  ADD COLUMN session_id UUID REFERENCES agent_sessions(id) ON DELETE SET NULL,
  ADD COLUMN include_projects BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN completed_at TIMESTAMPTZ;

ALTER TABLE memory_transfer_actions ALTER COLUMN external_content DROP NOT NULL;
ALTER TABLE memory_transfer_actions DROP CONSTRAINT memory_transfer_actions_user_id_team_id_source_message_key_key;
CREATE UNIQUE INDEX memory_transfer_actions_submission_key
  ON memory_transfer_actions(user_id, team_id, source_digest, include_projects);

ALTER TABLE project_creation_provenance DROP CONSTRAINT project_creation_provenance_pkey;
ALTER TABLE project_creation_provenance ADD COLUMN id UUID DEFAULT gen_random_uuid();
ALTER TABLE project_creation_provenance ADD PRIMARY KEY (id);

CREATE TABLE memory_transfer_outbox (
  action_id UUID PRIMARY KEY REFERENCES memory_transfer_actions(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  message_id UUID NOT NULL REFERENCES agent_messages(id) ON DELETE CASCADE,
  queued_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE FUNCTION purge_settled_memory_transfer_source() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.status = 'completed' AND OLD.status IS DISTINCT FROM NEW.status THEN
    UPDATE memory_transfer_actions action
       SET external_content = NULL,
           completed_at = COALESCE(action.completed_at, NOW())
     WHERE action.task_id = NEW.id
       AND action.external_content IS NOT NULL
       AND action.completed_at IS NULL
       AND EXISTS (
         SELECT 1
           FROM agent_sessions session
          WHERE session.id = action.session_id
            AND session.task_id = NEW.id
            AND session.status = 'idle'
       );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER memory_transfer_source_terminal_purge
  AFTER UPDATE OF status ON tasks
  FOR EACH ROW EXECUTE FUNCTION purge_settled_memory_transfer_source();
