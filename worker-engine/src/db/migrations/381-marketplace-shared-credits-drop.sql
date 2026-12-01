
DROP TABLE IF EXISTS marketplace_task_assignments;
ALTER TABLE projects DROP COLUMN IF EXISTS marketplace_task_hash;
ALTER TABLE teams DROP COLUMN IF EXISTS shared_credits_enabled;
DROP TABLE IF EXISTS marketplace_task_project_backfills;
DROP TABLE IF EXISTS team_credit_sharing_history;
DROP TABLE IF EXISTS team_credit_sharing;
DROP TABLE IF EXISTS credit_pool_holds;
ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_credit_pool_check;
ALTER TABLE usage_records DROP COLUMN IF EXISTS credit_pool;
