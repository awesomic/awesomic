DROP TABLE IF EXISTS gallery_categories;
DROP INDEX IF EXISTS idx_gallery_items_tags_gin;
ALTER TABLE gallery_items
  DROP CONSTRAINT IF EXISTS gallery_items_tags_shape,
  DROP CONSTRAINT IF EXISTS gallery_items_metadata_shape,
  DROP COLUMN IF EXISTS metadata,
  DROP COLUMN IF EXISTS tags,
  DROP COLUMN IF EXISTS motion_url;
