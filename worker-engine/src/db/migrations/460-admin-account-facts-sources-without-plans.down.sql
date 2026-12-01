DELETE FROM admin_account_facts WHERE plans IS NULL;

ALTER TABLE admin_account_facts
  DROP CONSTRAINT IF EXISTS admin_account_facts_some_read_check,
  DROP CONSTRAINT IF EXISTS admin_account_facts_plans_read_check,
  ALTER COLUMN plans SET NOT NULL,
  ALTER COLUMN fetched_at SET NOT NULL;
