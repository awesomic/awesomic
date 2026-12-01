CREATE OR REPLACE FUNCTION fence_project_workspace_rollout_mutation() RETURNS trigger AS $$
DECLARE
  scoped_project_id UUID;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.project_id IS DISTINCT FROM NEW.project_id THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'PROJECT_FILE_PROJECT_TRANSFER_FORBIDDEN';
  END IF;
  scoped_project_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.project_id ELSE NEW.project_id END;
  PERFORM id FROM projects WHERE id = scoped_project_id FOR KEY SHARE;
  IF EXISTS (
    SELECT 1
      FROM project_workspace_rollout_state
     WHERE project_id = scoped_project_id
       AND (
         state IN ('quiescing', 'quiesced', 'applying', 'failed')
         OR (
           state = 'enabled'
           AND current_setting('somic.workspace_sync_projection', true) IS DISTINCT FROM 'on'
         )
         OR (state = 'applied' AND origin <> 'native_project')
       )
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = 'P0001',
      MESSAGE = 'PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
