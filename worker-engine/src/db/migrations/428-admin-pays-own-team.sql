
CREATE OR REPLACE FUNCTION turn_payer_team_id(chat_id UUID, actor UUID) RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN admin_user.id IS NOT NULL THEN
      COALESCE(admin_user.team_id, (SELECT m.team_id FROM memberships m WHERE m.user_id = admin_user.id
                                     ORDER BY m.created_at ASC LIMIT 1))
    ELSE COALESCE(
      talent_chat_team_id(t.project_id, actor),
      (SELECT p.team_id
         FROM projects p
        WHERE p.id = t.project_id
          AND p.team_id <> t.team_id
          AND EXISTS (SELECT 1 FROM memberships pm WHERE pm.team_id = p.team_id AND pm.user_id = actor)
          AND NOT EXISTS (SELECT 1 FROM memberships cm WHERE cm.team_id = t.team_id AND cm.user_id = actor)),
      t.team_id)
  END
    FROM tasks t
    LEFT JOIN users admin_user ON admin_user.id = actor AND admin_user.role = 'admin'
   WHERE t.id = chat_id
$$;

UPDATE app_session_payers asp
   SET team_id = turn_payer_team_id(s.task_id, asp.user_id)
  FROM agent_sessions s, users u
 WHERE s.id = asp.agent_session_id
   AND u.id = asp.user_id
   AND u.role = 'admin'
   AND asp.team_id IS DISTINCT FROM turn_payer_team_id(s.task_id, asp.user_id);
