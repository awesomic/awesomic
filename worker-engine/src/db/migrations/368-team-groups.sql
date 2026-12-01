CREATE TABLE IF NOT EXISTS team_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  viewer_scope TEXT NOT NULL DEFAULT 'team' CHECK (viewer_scope IN ('all', 'team', 'own')),
  join_code UUID UNIQUE,
  new_member_budget_usd NUMERIC(12, 2) CHECK (new_member_budget_usd IS NULL OR new_member_budget_usd > 0),
  codex_route TEXT NOT NULL DEFAULT 'standard' CHECK (codex_route IN ('standard')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT team_groups_id_team_unique UNIQUE (id, team_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS team_groups_team_name_unique ON team_groups (team_id, lower(btrim(name)));

ALTER TABLE memberships ADD COLUMN IF NOT EXISTS group_id UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'memberships'::regclass AND conname = 'memberships_group_fk'
  ) THEN
    ALTER TABLE memberships ADD CONSTRAINT memberships_group_fk
      FOREIGN KEY (group_id, team_id) REFERENCES team_groups (id, team_id) ON DELETE NO ACTION;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'memberships'::regclass AND conname = 'memberships_group_members_only'
  ) THEN
    ALTER TABLE memberships ADD CONSTRAINT memberships_group_members_only
      CHECK (group_id IS NULL OR role = 'member');
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS memberships_group_id_idx ON memberships (group_id) WHERE group_id IS NOT NULL;

CREATE OR REPLACE FUNCTION memberships_apply_new_member_budget()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  default_budget NUMERIC(12, 2);
  team_started TIMESTAMPTZ;
BEGIN
  IF NEW.role IN ('member', 'admin') AND NEW.spend_limit_usd IS NULL THEN
    SELECT COALESCE(g.new_member_budget_usd, t.new_member_budget_usd), t.created_at
      INTO default_budget, team_started
      FROM teams t
      LEFT JOIN team_groups g ON g.id = NEW.group_id AND g.team_id = t.id
     WHERE t.id = NEW.team_id;
    IF default_budget IS NOT NULL THEN
      NEW.spend_limit_usd := default_budget;
      NEW.spend_limit_since := team_started;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
