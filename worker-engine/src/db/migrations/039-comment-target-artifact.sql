ALTER TABLE element_comments
  ADD COLUMN IF NOT EXISTS target_artifact_run_id UUID,
  ADD COLUMN IF NOT EXISTS target_artifact_phase TEXT;
