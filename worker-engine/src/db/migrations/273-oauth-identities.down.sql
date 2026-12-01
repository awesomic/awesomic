BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE password_hash IS NULL) THEN
    RAISE EXCEPTION
      'Cannot roll back 273-oauth-identities: % user(s) have a NULL password_hash (OAuth-only accounts). Reconcile them (set a password or delete the accounts) before rolling back — refusing here so the rollback does not drop user_oauth_identities and then fail to restore NOT NULL.',
      (SELECT count(*) FROM users WHERE password_hash IS NULL);
  END IF;
END $$;

DROP TABLE IF EXISTS user_oauth_identities;

ALTER TABLE users ALTER COLUMN password_hash SET NOT NULL;

COMMIT;
