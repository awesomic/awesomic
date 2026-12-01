ALTER TABLE teams DROP CONSTRAINT IF EXISTS teams_allowed_image_models_check;
ALTER TABLE teams DROP CONSTRAINT IF EXISTS teams_allowed_video_models_check;
ALTER TABLE teams DROP COLUMN IF EXISTS allowed_image_models;
ALTER TABLE teams DROP COLUMN IF EXISTS allowed_video_models;
