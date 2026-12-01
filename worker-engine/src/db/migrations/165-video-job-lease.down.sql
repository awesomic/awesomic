
DROP INDEX IF EXISTS idx_video_generation_jobs_lease;
ALTER TABLE video_generation_jobs DROP COLUMN IF EXISTS lease_expires_at;
