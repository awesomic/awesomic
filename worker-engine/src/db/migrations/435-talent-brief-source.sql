
ALTER TABLE marketplace_human_briefs
  ADD COLUMN brief_source TEXT
    CONSTRAINT marketplace_human_briefs_brief_source_check CHECK (brief_source IN ('agent', 'form'));
