DROP TRIGGER IF EXISTS trg_memberships_new_member_budget ON memberships;
DROP FUNCTION IF EXISTS memberships_apply_new_member_budget();

ALTER TABLE teams
  DROP CONSTRAINT IF EXISTS teams_new_member_budget_check,
  DROP CONSTRAINT IF EXISTS teams_budget_check,
  DROP COLUMN IF EXISTS new_member_budget_usd,
  DROP COLUMN IF EXISTS budget_since,
  DROP COLUMN IF EXISTS budget_usd;
