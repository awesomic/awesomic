DROP TRIGGER IF EXISTS trg_usage_records_mark_studio_absorbed ON usage_records;
DROP FUNCTION IF EXISTS usage_records_mark_studio_absorbed();

ALTER TABLE usage_records
  DROP COLUMN IF EXISTS studio_absorbed;

ALTER TABLE marketplace_human_briefs
  DROP COLUMN IF EXISTS briefing_messages_admitted;
