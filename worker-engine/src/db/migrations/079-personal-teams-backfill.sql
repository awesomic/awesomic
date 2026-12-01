
WITH teamless AS (
  SELECT u.id, u.email, u.name
    FROM users u
    LEFT JOIN memberships tm ON tm.user_id = u.id
   WHERE tm.user_id IS NULL
),
new_teams AS (
  INSERT INTO teams (name, slug)
  SELECT
    COALESCE(NULLIF(TRIM(t.name), ''), split_part(t.email, '@', 1), 'Workspace') || '''s Workspace',
    'personal-' || t.id::text
  FROM teamless t
  ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug
  RETURNING id, slug
),
new_memberships AS (
  INSERT INTO memberships (user_id, team_id, role)
  SELECT u.id, nt.id, 'owner'
    FROM new_teams nt
    JOIN users u ON nt.slug = 'personal-' || u.id::text
   WHERE NOT EXISTS (
     SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.team_id = nt.id
   )
  RETURNING user_id, team_id
)
UPDATE users u
   SET team_id = nm.team_id
  FROM new_memberships nm
 WHERE u.id = nm.user_id AND u.team_id IS NULL;
