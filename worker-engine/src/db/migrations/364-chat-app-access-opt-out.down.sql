DELETE FROM chat_app_access WHERE NOT enabled;
ALTER TABLE chat_app_access DROP COLUMN IF EXISTS enabled;
