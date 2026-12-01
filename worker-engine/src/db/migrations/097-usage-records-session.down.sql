
DELETE FROM usage_records WHERE session_id IS NOT NULL AND run_id IS NULL;
ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_attach_chk;
ALTER TABLE usage_records ALTER COLUMN run_id SET NOT NULL;
DROP INDEX IF EXISTS idx_usage_records_session;
ALTER TABLE usage_records DROP COLUMN session_id;
