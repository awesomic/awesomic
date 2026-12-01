\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL somic.workspace_sync_projection = 'on';
LOCK TABLE project_files IN ACCESS EXCLUSIVE MODE;
DELETE FROM project_files WHERE private_chat_id IS NOT NULL;
ALTER TABLE project_files DROP CONSTRAINT project_files_private_chat_status;
ALTER TABLE project_files DROP CONSTRAINT project_files_upload_status_check;
ALTER TABLE project_files
  ADD CONSTRAINT project_files_upload_status_check
  CHECK (upload_status IN ('pending', 'active', 'failed')) NOT VALID;
ALTER TABLE project_files DROP COLUMN private_chat_file_name;
ALTER TABLE project_files DROP COLUMN private_chat_id;
COMMIT;
