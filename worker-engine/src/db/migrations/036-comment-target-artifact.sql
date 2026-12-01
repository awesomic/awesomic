ALTER TABLE element_comments
  ADD COLUMN target_artifact_run_id UUID REFERENCES runs(id),
  ADD COLUMN target_artifact_phase TEXT;
