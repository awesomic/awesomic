DROP TABLE IF EXISTS lifecycle_email_settings;
ALTER TABLE users DROP COLUMN IF EXISTS lifecycle_email_opted_out_at;
DROP TABLE IF EXISTS lifecycle_email_sends;
