
ALTER TABLE video_projects
  ADD COLUMN excluded_video_models TEXT[] NOT NULL DEFAULT '{}'::text[];
