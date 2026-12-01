CREATE OR REPLACE FUNCTION app_session_payers_record() RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO app_session_payers (composio_session_id, user_id, team_id, agent_session_id)
  SELECT NEW.composio_session_id, NEW.user_id, t.team_id, NEW.agent_session_id
    FROM agent_sessions s JOIN tasks t ON t.id = s.task_id
   WHERE s.id = NEW.agent_session_id
  ON CONFLICT (composio_session_id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP FUNCTION IF EXISTS turn_payer_team_id(UUID, UUID);
ALTER TABLE project_chat_held_posts DROP COLUMN IF EXISTS payer_team_id;
