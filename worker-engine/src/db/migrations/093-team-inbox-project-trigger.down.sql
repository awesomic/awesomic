DROP TRIGGER IF EXISTS trg_teams_ensure_inbox_project ON teams;
DROP TRIGGER IF EXISTS trg_ensure_team_inbox ON teams;
DROP FUNCTION IF EXISTS ensure_team_inbox_project();
