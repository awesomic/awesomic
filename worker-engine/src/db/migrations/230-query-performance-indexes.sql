
CREATE INDEX agent_messages_error_event_idx
  ON agent_messages (created_at DESC, session_id)
  WHERE message_type = 'error';

CREATE INDEX agent_messages_tool_result_error_idx
  ON agent_messages (created_at DESC, session_id)
  WHERE message_type = 'tool_result' AND (content ->> 'isError') = 'true';

CREATE INDEX agent_messages_sub_agent_error_idx
  ON agent_messages (created_at DESC, session_id)
  WHERE message_type = 'sub_agent' AND (content ->> 'kind') = 'errored';

CREATE INDEX sites_root_file_active_idx
  ON sites (root_file_id, updated_at DESC, id DESC)
  WHERE status <> 'archived';

CREATE INDEX project_file_versions_storage_path_idx
  ON project_file_versions (storage_path, file_id);

CREATE INDEX project_files_project_lower_name_idx
  ON project_files (project_id, lower(name));
