ALTER TABLE element_comments
  ADD COLUMN IF NOT EXISTS page_slug TEXT NOT NULL DEFAULT 'index',
  ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'page';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'element_comments_scope_check'
  ) THEN
    ALTER TABLE element_comments
      ADD CONSTRAINT element_comments_scope_check CHECK (scope IN ('page', 'shared'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_comments_page ON element_comments(run_id, page_slug);
CREATE INDEX IF NOT EXISTS idx_comments_shared ON element_comments(run_id) WHERE scope = 'shared';
