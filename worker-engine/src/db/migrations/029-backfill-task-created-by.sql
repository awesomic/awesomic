

UPDATE tasks t
SET created_by = (
  SELECT m.user_id
  FROM memberships m
  WHERE m.team_id = t.team_id AND m.role = 'owner'
  LIMIT 1
)
WHERE t.created_by IS NULL
  AND t.team_id IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM memberships m
    WHERE m.team_id = t.team_id AND m.role = 'owner'
  );
