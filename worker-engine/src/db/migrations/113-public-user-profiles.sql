
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS profile_public BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE gallery_items
  ADD COLUMN IF NOT EXISTS showcase_sort_order INTEGER;

CREATE INDEX IF NOT EXISTS idx_gallery_submitted_by
  ON gallery_items(submitted_by)
  WHERE submitted_by IS NOT NULL;
