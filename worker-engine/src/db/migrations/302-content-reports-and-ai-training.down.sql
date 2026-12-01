ALTER TABLE users DROP COLUMN IF EXISTS ai_training_updated_at;
ALTER TABLE users DROP COLUMN IF EXISTS ai_training_allowed;
DROP TABLE IF EXISTS content_reports;
