
ALTER TABLE video_projects DROP COLUMN IF EXISTS export_stale;
ALTER TABLE video_generation_jobs DROP COLUMN IF EXISTS source_video_comment_id;
