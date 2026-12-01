ALTER TABLE personal_memory_refresh_settings
  DROP CONSTRAINT personal_memory_refresh_settings_provider_check,
  DROP CONSTRAINT personal_memory_refresh_settings_model_check;

UPDATE personal_memory_refresh_settings
   SET provider = 'cursor', model = 'cursor/gemini-3.7-flash-high', updated_at = NOW();

UPDATE personal_memory_refresh_settings
   SET window_start_minute = 120, updated_at = NOW()
 WHERE window_start_minute = 240;

ALTER TABLE personal_memory_refresh_settings
  ALTER COLUMN provider SET DEFAULT 'cursor',
  ALTER COLUMN model SET DEFAULT 'cursor/gemini-3.7-flash-high',
  ALTER COLUMN window_start_minute SET DEFAULT 120,
  ADD CONSTRAINT personal_memory_refresh_settings_provider_check CHECK (provider = 'cursor'),
  ADD CONSTRAINT personal_memory_refresh_settings_model_check CHECK (model = 'cursor/gemini-3.7-flash-high');
