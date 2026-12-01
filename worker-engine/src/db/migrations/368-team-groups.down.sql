CREATE OR REPLACE FUNCTION memberships_apply_new_member_budget()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  default_budget NUMERIC(12, 2);
  team_started TIMESTAMPTZ;
BEGIN
  IF NEW.role IN ('member', 'admin') AND NEW.spend_limit_usd IS NULL THEN
    SELECT t.new_member_budget_usd, t.created_at INTO default_budget, team_started
    FROM teams t WHERE t.id = NEW.team_id;
    IF default_budget IS NOT NULL THEN
      NEW.spend_limit_usd := default_budget;
      NEW.spend_limit_since := team_started;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

ALTER TABLE memberships
  DROP CONSTRAINT IF EXISTS memberships_group_members_only,
  DROP CONSTRAINT IF EXISTS memberships_group_fk,
  DROP COLUMN IF EXISTS group_id;
DROP TABLE IF EXISTS team_groups;
