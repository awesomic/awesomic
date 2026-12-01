ALTER TABLE marketplace_human_briefs
  ADD COLUMN IF NOT EXISTS preferred_talent_marketplace_user_id BIGINT
    CONSTRAINT marketplace_human_briefs_preferred_talent_id_check CHECK (preferred_talent_marketplace_user_id > 0),
  ADD COLUMN IF NOT EXISTS preferred_talent_name TEXT,
  ADD CONSTRAINT marketplace_human_briefs_preferred_talent_pair_check
    CHECK ((preferred_talent_marketplace_user_id IS NULL) = (preferred_talent_name IS NULL));
