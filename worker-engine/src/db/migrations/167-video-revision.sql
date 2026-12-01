
ALTER TABLE video_generation_jobs
  ADD COLUMN source_video_comment_id UUID REFERENCES video_comments(id) ON DELETE SET NULL;

ALTER TABLE video_projects
  ADD COLUMN export_stale BOOLEAN NOT NULL DEFAULT false;
