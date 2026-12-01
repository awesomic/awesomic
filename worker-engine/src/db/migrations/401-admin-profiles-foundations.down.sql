DROP TABLE IF EXISTS admin_account_facts;
DROP INDEX IF EXISTS user_actions_at_idx;
DROP TABLE IF EXISTS user_actions;
DROP TRIGGER IF EXISTS users_email_verified_at_trg ON users;
DROP FUNCTION IF EXISTS users_set_email_verified_at();
DROP INDEX IF EXISTS idx_users_team;
ALTER TABLE users
  DROP COLUMN IF EXISTS email_verified_at,
  DROP COLUMN IF EXISTS is_test_account,
  DROP COLUMN IF EXISTS activation_source,
  DROP COLUMN IF EXISTS activation_kind,
  DROP COLUMN IF EXISTS activated_at;
