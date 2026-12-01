DROP TRIGGER IF EXISTS gallery_cover_initial_admission_after_item_mutation ON gallery_items;
DROP FUNCTION IF EXISTS enqueue_initial_gallery_cover_admission();
DROP TABLE IF EXISTS gallery_cover_admission_jobs;

DROP TRIGGER IF EXISTS gallery_cover_cleanup_before_render_delete ON gallery_cover_renders;
DROP FUNCTION IF EXISTS enqueue_gallery_cover_cleanup_before_render_delete();
DROP TABLE IF EXISTS gallery_cover_cleanup_jobs;

ALTER TABLE gallery_items
  DROP COLUMN IF EXISTS active_cover_render_id;

DROP TABLE IF EXISTS gallery_cover_renders;
