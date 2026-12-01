
CREATE OR REPLACE FUNCTION turn_payer_team_id(chat_id UUID, actor UUID) RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    talent_chat_team_id(t.project_id, actor),
    (SELECT p.team_id
       FROM projects p
      WHERE p.id = t.project_id
        AND p.team_id <> t.team_id
        AND EXISTS (SELECT 1 FROM memberships pm WHERE pm.team_id = p.team_id AND pm.user_id = actor)
        AND NOT EXISTS (SELECT 1 FROM memberships cm WHERE cm.team_id = t.team_id AND cm.user_id = actor)),
    t.team_id)
    FROM tasks t
   WHERE t.id = chat_id
$$;
UPDATE app_session_payers asp
   SET team_id = turn_payer_team_id(s.task_id, asp.user_id)
  FROM agent_sessions s
  JOIN tasks t ON t.id = s.task_id
 WHERE s.id = asp.agent_session_id
   AND talent_chat_team_id(t.project_id, asp.user_id) IS NOT NULL
   AND asp.team_id IS DISTINCT FROM turn_payer_team_id(s.task_id, asp.user_id);
