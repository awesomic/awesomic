ALTER TABLE gallery_items
  DROP COLUMN IF EXISTS unrecoverable_reason,
  DROP COLUMN IF EXISTS previous_publish_id,
  DROP COLUMN IF EXISTS active_publish_id;

DROP TABLE IF EXISTS gallery_publish_files;
DROP TABLE IF EXISTS gallery_publishes;
