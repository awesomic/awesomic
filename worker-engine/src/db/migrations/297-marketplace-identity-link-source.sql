ALTER TABLE marketplace_identities
  ADD COLUMN IF NOT EXISTS link_source TEXT NOT NULL DEFAULT 'email_match'
    CONSTRAINT marketplace_identities_link_source_check CHECK (link_source IN ('email_match', 'migration'));
