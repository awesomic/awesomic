
DROP INDEX IF EXISTS idx_gallery_submitted_by;

ALTER TABLE gallery_items DROP COLUMN IF EXISTS showcase_sort_order;

ALTER TABLE users DROP COLUMN IF EXISTS profile_public;
