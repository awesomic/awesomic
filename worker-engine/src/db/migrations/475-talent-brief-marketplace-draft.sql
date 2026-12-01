
ALTER TABLE marketplace_human_briefs
  DROP CONSTRAINT IF EXISTS marketplace_human_briefs_brief_source_check,
  ADD CONSTRAINT marketplace_human_briefs_brief_source_check
    CHECK (brief_source IN ('agent', 'form', 'marketplace')) NOT VALID,
  ADD COLUMN IF NOT EXISTS form_draft JSONB;
