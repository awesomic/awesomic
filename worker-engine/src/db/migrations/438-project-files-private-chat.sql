SET LOCAL lock_timeout = '5s';

ALTER TABLE project_files ADD COLUMN private_chat_id UUID;
ALTER TABLE project_files ADD COLUMN private_chat_file_name TEXT;

ALTER TABLE project_files DROP CONSTRAINT project_files_upload_status_check;
ALTER TABLE project_files
  ADD CONSTRAINT project_files_upload_status_check
  CHECK (upload_status IN ('pending', 'active', 'failed', 'private')) NOT VALID;

ALTER TABLE project_files
  ADD CONSTRAINT project_files_private_chat_status
  CHECK (
    (upload_status = 'private' AND private_chat_id IS NOT NULL)
    OR (upload_status <> 'private' AND (private_chat_id IS NULL OR upload_status IN ('pending', 'failed')))
  ) NOT VALID;
