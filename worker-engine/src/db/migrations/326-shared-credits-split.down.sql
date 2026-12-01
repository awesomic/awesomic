DROP TABLE IF EXISTS credit_pool_holds;
ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_credit_pool_check;
ALTER TABLE usage_records DROP COLUMN IF EXISTS credit_pool;
DROP TABLE IF EXISTS team_credit_sharing;
