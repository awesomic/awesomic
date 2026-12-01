DROP TABLE IF EXISTS safety_screen_spend;
DROP INDEX IF EXISTS idx_site_publishes_creator_published;
DROP TABLE IF EXISTS safety_screen_candidates;
DROP INDEX IF EXISTS idx_safety_reports_user_notified;
DELETE FROM safety_reports
 WHERE category = 'evasion_attempt' OR cardinality(message_ids) NOT BETWEEN 1 AND 5;
ALTER TABLE safety_reports DROP CONSTRAINT IF EXISTS safety_reports_message_ids_check;
ALTER TABLE safety_reports ADD CONSTRAINT safety_reports_message_ids_check
  CHECK (cardinality(message_ids) BETWEEN 1 AND 5);
ALTER TABLE safety_reports DROP CONSTRAINT IF EXISTS safety_reports_category_check;
ALTER TABLE safety_reports ADD CONSTRAINT safety_reports_category_check CHECK (category IN (
  'attack_on_studio', 'attack_on_third_party', 'credential_theft', 'malware', 'fraud',
  'illegal_content', 'other_abuse'));
ALTER TABLE safety_reports
  DROP COLUMN IF EXISTS notified_at,
  DROP COLUMN IF EXISTS benign_explanation,
  DROP COLUMN IF EXISTS supervisor_model,
  DROP COLUMN IF EXISTS supervisor_confidence,
  DROP COLUMN IF EXISTS supervisor_reasoning,
  DROP COLUMN IF EXISTS supervisor_verdict;
