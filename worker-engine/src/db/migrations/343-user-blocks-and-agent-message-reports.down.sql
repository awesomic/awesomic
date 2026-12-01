DELETE FROM content_reports WHERE target_type = 'agent_message';
ALTER TABLE content_reports DROP CONSTRAINT IF EXISTS content_reports_target_type_check;
ALTER TABLE content_reports ADD CONSTRAINT content_reports_target_type_check
  CHECK (target_type IN ('gallery_item', 'user_profile', 'agent_preview'));
DROP TABLE IF EXISTS user_blocks;
