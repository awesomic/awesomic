UPDATE marketplace_human_briefs SET brief_source = 'form' WHERE brief_source = 'marketplace';
ALTER TABLE marketplace_human_briefs
  DROP CONSTRAINT IF EXISTS marketplace_human_briefs_brief_source_check,
  ADD CONSTRAINT marketplace_human_briefs_brief_source_check CHECK (brief_source IN ('agent', 'form')) NOT VALID,
  DROP COLUMN IF EXISTS form_draft;
