
ALTER TABLE teams DROP COLUMN IF EXISTS feature_flags;
ALTER TABLE teams DROP COLUMN IF EXISTS design_md;

DROP INDEX IF EXISTS idx_tasks_project_updated;
ALTER TABLE tasks DROP COLUMN IF EXISTS project_id;

DROP INDEX IF EXISTS idx_chat_scopes_file;
DROP INDEX IF EXISTS idx_chat_scopes_folder;
DROP INDEX IF EXISTS idx_chat_scopes_project;
DROP INDEX IF EXISTS idx_chat_scopes_task;
DROP TABLE IF EXISTS chat_scopes;

DROP TRIGGER IF EXISTS trg_cleanup_canvas_on_run_delete    ON runs;
DROP TRIGGER IF EXISTS trg_cleanup_canvas_on_folder_delete ON project_folders;
DROP TRIGGER IF EXISTS trg_cleanup_canvas_on_file_delete   ON project_files;
DROP FUNCTION IF EXISTS cleanup_orphan_canvas_items();
DROP TRIGGER IF EXISTS trg_cleanup_canvas_on_file_soft_delete ON project_files;
DROP TRIGGER IF EXISTS trg_cleanup_canvas_on_folder_soft_delete ON project_folders;
DROP FUNCTION IF EXISTS cleanup_orphan_canvas_items_on_soft_delete();
DROP TRIGGER IF EXISTS trg_canvas_items_updated_at ON project_canvas_items;
DROP INDEX IF EXISTS idx_canvas_items_project;
DROP TABLE IF EXISTS project_canvas_items;

ALTER TABLE IF EXISTS project_files DROP CONSTRAINT IF EXISTS fk_project_files_current_version;
DROP INDEX IF EXISTS idx_file_versions_file;
DROP TABLE IF EXISTS project_file_versions;

DROP TRIGGER IF EXISTS trg_project_files_updated_at ON project_files;
DROP INDEX IF EXISTS idx_project_files_source_run;
DROP INDEX IF EXISTS idx_project_files_purpose_trgm;
DROP INDEX IF EXISTS idx_project_files_labels;
DROP INDEX IF EXISTS idx_project_files_idempotency;
DROP INDEX IF EXISTS idx_project_files_one_design_md_per_folder;
DROP INDEX IF EXISTS idx_project_files_kind;
DROP INDEX IF EXISTS idx_project_files_project_updated;
DROP INDEX IF EXISTS idx_project_files_folder;
DROP INDEX IF EXISTS idx_project_files_unique_name;
DROP TABLE IF EXISTS project_files;

DROP TRIGGER IF EXISTS trg_project_folders_cycle_check ON project_folders;
DROP FUNCTION IF EXISTS check_folder_cycle();
DROP TRIGGER IF EXISTS trg_project_folders_updated_at ON project_folders;
DROP INDEX IF EXISTS idx_project_folders_parent;
DROP INDEX IF EXISTS idx_project_folders_unique_name;
DROP TABLE IF EXISTS project_folders;

DROP TRIGGER IF EXISTS trg_projects_updated_at ON projects;
DROP INDEX IF EXISTS uq_projects_team_inbox;
DROP INDEX IF EXISTS idx_projects_team_updated;
DROP TABLE IF EXISTS projects;

