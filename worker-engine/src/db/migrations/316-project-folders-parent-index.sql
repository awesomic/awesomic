CREATE INDEX IF NOT EXISTS idx_project_folders_parent_folder_id
  ON project_folders (parent_folder_id);
CREATE INDEX IF NOT EXISTS idx_project_files_parent_folder_id
  ON project_files (parent_folder_id);
