DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'memberships' AND column_name = 'spend_limit_usd'
      AND table_schema = ANY (current_schemas(false))
  ) AND EXISTS (SELECT 1 FROM memberships WHERE spend_limit_usd IS NOT NULL) THEN
    RAISE EXCEPTION 'memberships still hold team-set spending limits; clear them before dropping the columns';
  END IF;
END $$;

ALTER TABLE memberships
  DROP CONSTRAINT IF EXISTS memberships_spend_limit_check,
  DROP COLUMN IF EXISTS spend_limit_since,
  DROP COLUMN IF EXISTS spend_limit_usd;
