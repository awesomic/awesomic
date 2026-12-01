ALTER TABLE teams
  ADD COLUMN IF NOT EXISTS budget_usd NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS budget_since TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS new_member_budget_usd NUMERIC(12, 2);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'teams'::regclass AND conname = 'teams_budget_check'
  ) THEN
    ALTER TABLE teams ADD CONSTRAINT teams_budget_check CHECK (
      (budget_usd IS NULL AND budget_since IS NULL)
      OR (budget_usd IS NOT NULL AND budget_usd > 0 AND budget_since IS NOT NULL)
    );
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'teams'::regclass AND conname = 'teams_new_member_budget_check'
  ) THEN
    ALTER TABLE teams ADD CONSTRAINT teams_new_member_budget_check CHECK (
      new_member_budget_usd IS NULL OR new_member_budget_usd > 0
    );
  END IF;
END $$;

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

DROP TRIGGER IF EXISTS trg_memberships_new_member_budget ON memberships;
CREATE TRIGGER trg_memberships_new_member_budget
  BEFORE INSERT ON memberships
  FOR EACH ROW EXECUTE FUNCTION memberships_apply_new_member_budget();
