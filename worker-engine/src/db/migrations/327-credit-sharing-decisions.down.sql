DROP TABLE IF EXISTS team_credit_sharing_history;
ALTER TABLE team_credit_sharing
  DROP COLUMN IF EXISTS updated_at,
  DROP COLUMN IF EXISTS updated_by,
  DROP COLUMN IF EXISTS eligible_checked_at,
  DROP COLUMN IF EXISTS decision_state;
