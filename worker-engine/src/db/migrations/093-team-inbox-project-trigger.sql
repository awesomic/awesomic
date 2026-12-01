
CREATE OR REPLACE FUNCTION ensure_team_inbox_project() RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO projects (team_id, name, slug, description, kind, visibility, status)
  SELECT
    NEW.id,
    'Default Project',
    'default-project-' || LEFT(NEW.id::text, 8),
    'Imported tasks and generations created before Projects.',
    'inbox',
    'team',
    'active'
  WHERE NOT EXISTS (
    SELECT 1
      FROM projects p
     WHERE p.team_id = NEW.id
       AND p.kind = 'inbox'
  );

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_teams_ensure_inbox_project ON teams;
CREATE TRIGGER trg_teams_ensure_inbox_project
  AFTER INSERT ON teams
  FOR EACH ROW EXECUTE FUNCTION ensure_team_inbox_project();

INSERT INTO projects (team_id, name, slug, description, kind, visibility, status)
SELECT
  t.id,
  'Default Project',
  'default-project-' || LEFT(t.id::text, 8),
  'Imported tasks and generations created before Projects.',
  'inbox',
  'team',
  'active'
FROM teams t
WHERE NOT EXISTS (
  SELECT 1
    FROM projects p
   WHERE p.team_id = t.id
     AND p.kind = 'inbox'
);
