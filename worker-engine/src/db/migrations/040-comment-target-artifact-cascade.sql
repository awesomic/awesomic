ALTER TABLE element_comments
  DROP CONSTRAINT IF EXISTS element_comments_target_artifact_run_id_fkey;

ALTER TABLE element_comments
  ADD CONSTRAINT element_comments_target_artifact_run_id_fkey
  FOREIGN KEY (target_artifact_run_id) REFERENCES runs(id) ON DELETE CASCADE;
