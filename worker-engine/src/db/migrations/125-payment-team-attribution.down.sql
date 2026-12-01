DROP INDEX IF EXISTS idx_subscription_payments_team_paid;
DROP INDEX IF EXISTS idx_credit_topups_team_created;
ALTER TABLE subscription_payments DROP COLUMN IF EXISTS team_id;
ALTER TABLE credit_topups DROP COLUMN IF EXISTS team_id;
