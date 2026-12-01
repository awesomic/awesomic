ALTER TABLE memberships
  ADD COLUMN IF NOT EXISTS spend_limit_usd NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS spend_limit_since TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'memberships'::regclass AND conname = 'memberships_spend_limit_check'
  ) THEN
    ALTER TABLE memberships ADD CONSTRAINT memberships_spend_limit_check CHECK (
      (spend_limit_usd IS NULL AND spend_limit_since IS NULL)
      OR (spend_limit_usd >= 0 AND spend_limit_since IS NOT NULL)
    );
  END IF;
END $$;

UPDATE credit_topups SET is_personal_budget = false WHERE is_personal_budget;
