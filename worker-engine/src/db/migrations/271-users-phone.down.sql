DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE phone IS NOT NULL) THEN
    RAISE EXCEPTION 'cannot roll back 271-users-phone: captured phone numbers exist; export and clear users.phone under audit before dropping the column';
  END IF;
END
$$;

ALTER TABLE users DROP COLUMN IF EXISTS phone;
