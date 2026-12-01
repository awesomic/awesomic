DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM video_generation_jobs WHERE project_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot roll back migration 254 while canonical video generation jobs exist';
  END IF;
END $$;

DROP INDEX IF EXISTS idx_video_generation_jobs_project_id;
DROP INDEX IF EXISTS idx_video_generation_jobs_result_file_id;
ALTER TABLE video_generation_jobs
  DROP CONSTRAINT IF EXISTS video_generation_jobs_exactly_one_owner,
  DROP CONSTRAINT IF EXISTS video_generation_jobs_result_file_id_fkey,
  DROP COLUMN IF EXISTS session_id,
  DROP COLUMN IF EXISTS task_id,
  DROP COLUMN IF EXISTS result_file_id,
  DROP COLUMN IF EXISTS project_id;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM video_generation_jobs WHERE video_project_id IS NULL) THEN
    ALTER TABLE video_generation_jobs ALTER COLUMN video_project_id SET NOT NULL;
  END IF;
END $$;
