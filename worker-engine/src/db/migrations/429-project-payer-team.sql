
CREATE OR REPLACE FUNCTION pays_with_own_team(project UUID, person UUID) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM users u WHERE u.id = person AND u.role = 'admin')
      OR talent_chat_team_id(project, person) IS NOT NULL
$$;

CREATE OR REPLACE FUNCTION person_payer_team_id(person UUID) RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(u.team_id, (SELECT m.team_id FROM memberships m WHERE m.user_id = u.id
                               ORDER BY m.created_at ASC LIMIT 1))
    FROM users u
   WHERE u.id = person
$$;

CREATE OR REPLACE FUNCTION turn_payer_team_id(chat_id UUID, actor UUID) RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN pays_with_own_team(t.project_id, actor) THEN person_payer_team_id(actor)
    ELSE COALESCE(
      (SELECT p.team_id
         FROM projects p
        WHERE p.id = t.project_id
          AND p.team_id <> t.team_id
          AND EXISTS (SELECT 1 FROM memberships pm WHERE pm.team_id = p.team_id AND pm.user_id = actor)
          AND NOT EXISTS (SELECT 1 FROM memberships cm WHERE cm.team_id = t.team_id AND cm.user_id = actor)),
      t.team_id)
  END
    FROM tasks t
   WHERE t.id = chat_id
$$;

CREATE OR REPLACE FUNCTION project_payer_team_id(project UUID, actor UUID) RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN pays_with_own_team(p.id, actor) THEN person_payer_team_id(actor) ELSE p.team_id END
    FROM projects p
   WHERE p.id = project
$$;
