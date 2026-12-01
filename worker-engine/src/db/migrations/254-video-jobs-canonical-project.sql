ALTER TABLE video_generation_jobs
  ALTER COLUMN video_project_id DROP NOT NULL,
  ADD COLUMN project_id UUID REFERENCES projects(id) ON DELETE CASCADE,
  ADD COLUMN task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
  ADD COLUMN session_id UUID REFERENCES agent_sessions(id) ON DELETE SET NULL,
  ADD COLUMN result_file_id UUID REFERENCES project_files(id) ON DELETE CASCADE,
  ADD CONSTRAINT video_generation_jobs_exactly_one_owner
    CHECK ((video_project_id IS NOT NULL) <> (project_id IS NOT NULL));

CREATE INDEX idx_video_generation_jobs_project_id
  ON video_generation_jobs (project_id)
  WHERE project_id IS NOT NULL;

CREATE INDEX idx_video_generation_jobs_result_file_id
  ON video_generation_jobs (result_file_id)
  WHERE result_file_id IS NOT NULL;
