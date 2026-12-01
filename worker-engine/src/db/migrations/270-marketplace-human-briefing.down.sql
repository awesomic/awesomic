DROP INDEX IF EXISTS marketplace_human_briefs_connection_state_idx;
DROP TABLE IF EXISTS marketplace_human_create_receipts;
DROP TABLE IF EXISTS marketplace_human_briefs;
ALTER TABLE agent_sessions DROP CONSTRAINT IF EXISTS agent_sessions_purpose_check;
ALTER TABLE agent_sessions DROP COLUMN IF EXISTS purpose;
