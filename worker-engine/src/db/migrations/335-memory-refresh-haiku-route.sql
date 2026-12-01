ALTER TABLE personal_memory_refresh_settings
  DROP CONSTRAINT personal_memory_refresh_settings_provider_check,
  DROP CONSTRAINT personal_memory_refresh_settings_model_check;

UPDATE personal_memory_refresh_settings
   SET provider = 'anthropic', model = 'claude-haiku-5-5', updated_at = NOW();

UPDATE personal_memory_refresh_settings
   SET window_start_minute = 240, updated_at = NOW()
 WHERE window_start_minute = 120;

UPDATE personal_memory_refresh_settings
   SET enabled = TRUE, consecutive_failures = 0, paused_reason = NULL, updated_at = NOW()
 WHERE paused_reason = 'two_consecutive_failures';

ALTER TABLE personal_memory_refresh_settings
  ALTER COLUMN provider SET DEFAULT 'anthropic',
  ALTER COLUMN model SET DEFAULT 'claude-haiku-5-5',
  ALTER COLUMN window_start_minute SET DEFAULT 240,
  ADD CONSTRAINT personal_memory_refresh_settings_provider_check CHECK (provider = 'anthropic'),
  ADD CONSTRAINT personal_memory_refresh_settings_model_check CHECK (model = 'claude-haiku-5-5');
