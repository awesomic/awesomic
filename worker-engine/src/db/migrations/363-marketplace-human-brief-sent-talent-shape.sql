ALTER TABLE marketplace_human_briefs
  ADD COLUMN IF NOT EXISTS preferred_talent_id_sent BOOLEAN;
