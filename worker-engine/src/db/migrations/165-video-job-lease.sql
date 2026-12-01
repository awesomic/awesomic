
ALTER TABLE video_generation_jobs
  ADD COLUMN lease_expires_at TIMESTAMPTZ;

CREATE INDEX idx_video_generation_jobs_lease
  ON video_generation_jobs (lease_expires_at)
  WHERE status IN ('running', 'polling');
