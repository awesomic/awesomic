UPDATE video_generation_jobs
   SET status = 'failed',
       error = COALESCE(error, 'Provider submission outcome was ambiguous before rollback.')
 WHERE status = 'ambiguous';

UPDATE video_generation_jobs
   SET status = 'failed',
       error = COALESCE(error, 'Provider job expired before rollback.')
 WHERE status = 'expired';

ALTER TABLE video_generation_jobs
  DROP CONSTRAINT IF EXISTS video_generation_jobs_status_check;

ALTER TABLE video_generation_jobs
  ADD CONSTRAINT video_generation_jobs_status_check
  CHECK (status IN (
    'queued', 'running', 'polling',
    'completed', 'failed', 'cancelled'
  ));

DROP INDEX IF EXISTS idx_video_generation_jobs_one_inflight_per_node;
CREATE UNIQUE INDEX idx_video_generation_jobs_one_inflight_per_node
  ON video_generation_jobs (node_id)
  WHERE status IN ('queued', 'running', 'polling');

DROP INDEX IF EXISTS idx_video_generation_jobs_one_inflight_export;
CREATE UNIQUE INDEX idx_video_generation_jobs_one_inflight_export
  ON video_generation_jobs (video_project_id)
  WHERE job_type = 'export' AND status IN ('queued', 'running', 'polling');
