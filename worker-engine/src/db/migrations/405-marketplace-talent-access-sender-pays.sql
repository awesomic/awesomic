
CREATE OR REPLACE FUNCTION turn_payer_team_id(chat_id UUID, actor UUID) RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((
    SELECT p.team_id
      FROM projects p
     WHERE p.id = t.project_id
       AND p.team_id <> t.team_id
       AND EXISTS (SELECT 1 FROM memberships pm WHERE pm.team_id = p.team_id AND pm.user_id = actor)
       AND NOT EXISTS (SELECT 1 FROM memberships cm WHERE cm.team_id = t.team_id AND cm.user_id = actor)
  ), t.team_id)
    FROM tasks t
   WHERE t.id = chat_id
$$;
CREATE OR REPLACE FUNCTION app_session_payers_record() RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO app_session_payers (composio_session_id, user_id, team_id, agent_session_id)
  SELECT NEW.composio_session_id, NEW.user_id, turn_payer_team_id(s.task_id, NEW.user_id), NEW.agent_session_id
    FROM agent_sessions s
   WHERE s.id = NEW.agent_session_id
  ON CONFLICT (composio_session_id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
UPDATE app_session_payers asp
   SET team_id = turn_payer_team_id(s.task_id, asp.user_id)
  FROM agent_sessions s
  JOIN tasks t ON t.id = s.task_id
  JOIN projects p ON p.id = t.project_id
 WHERE s.id = asp.agent_session_id
   AND p.team_id <> t.team_id
   AND asp.team_id IS DISTINCT FROM turn_payer_team_id(s.task_id, asp.user_id);

ALTER TABLE project_chat_held_posts ADD COLUMN IF NOT EXISTS payer_team_id UUID REFERENCES teams(id) ON DELETE SET NULL;
