DROP TABLE IF EXISTS chat_notification_prefs;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_chat_push_default_check;
ALTER TABLE users DROP COLUMN IF EXISTS chat_push_default;
