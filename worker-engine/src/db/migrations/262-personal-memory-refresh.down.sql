DROP TRIGGER IF EXISTS users_default_personal_memory_refresh ON users;
DROP FUNCTION IF EXISTS create_default_personal_memory_refresh_state();
DROP TABLE IF EXISTS personal_memory_refresh_runs;
DROP TABLE IF EXISTS personal_memory_refresh_settings;
DELETE FROM personal_memory WHERE retired_at IS NOT NULL;
DROP INDEX IF EXISTS personal_memory_active_user_category_digest_key;
ALTER TABLE personal_memory
  ADD CONSTRAINT personal_memory_user_id_category_content_digest_key
  UNIQUE (user_id, category, content_digest);
ALTER TABLE personal_memory DROP COLUMN IF EXISTS retire_reason;
ALTER TABLE personal_memory DROP COLUMN IF EXISTS retired_at;
DROP TYPE IF EXISTS personal_memory_refresh_status;
