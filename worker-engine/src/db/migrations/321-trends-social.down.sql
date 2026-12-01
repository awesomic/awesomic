DROP TABLE IF EXISTS gallery_item_copies;
DROP TABLE IF EXISTS gallery_likes;
ALTER TABLE gallery_items
  DROP CONSTRAINT IF EXISTS gallery_items_models_shape,
  DROP COLUMN IF EXISTS models;
