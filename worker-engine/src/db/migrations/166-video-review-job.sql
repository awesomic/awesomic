
ALTER TABLE video_generation_jobs DROP CONSTRAINT IF EXISTS video_generation_jobs_job_type_check;
ALTER TABLE video_generation_jobs ADD CONSTRAINT video_generation_jobs_job_type_check
  CHECK (job_type IN ('image', 'video', 'export', 'review'));
