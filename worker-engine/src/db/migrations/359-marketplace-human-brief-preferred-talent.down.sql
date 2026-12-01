ALTER TABLE marketplace_human_briefs
  DROP CONSTRAINT IF EXISTS marketplace_human_briefs_preferred_talent_pair_check,
  DROP COLUMN IF EXISTS preferred_talent_name,
  DROP COLUMN IF EXISTS preferred_talent_marketplace_user_id;
