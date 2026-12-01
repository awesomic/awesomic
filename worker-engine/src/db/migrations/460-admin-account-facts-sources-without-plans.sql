
ALTER TABLE admin_account_facts
  ALTER COLUMN plans DROP NOT NULL,
  ALTER COLUMN fetched_at DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'admin_account_facts_plans_read_check'
       AND conrelid = 'admin_account_facts'::regclass
  ) THEN
    ALTER TABLE admin_account_facts
      ADD CONSTRAINT admin_account_facts_plans_read_check CHECK ((plans IS NULL) = (fetched_at IS NULL));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'admin_account_facts_some_read_check'
       AND conrelid = 'admin_account_facts'::regclass
  ) THEN
    ALTER TABLE admin_account_facts
      ADD CONSTRAINT admin_account_facts_some_read_check CHECK (plans IS NOT NULL OR sources IS NOT NULL);
  END IF;
END $$;
