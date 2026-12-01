import { WorkerError } from "@/shared/errors.ts";

/**
 * A restore the current tree cannot take back without overwriting or renaming
 * something. One error for a file and a folder restore, so the Files UI maps
 * every reason through `describeProjectFilesError` (`FILE_RESTORE_CONFLICT`).
 */
export class FileRestoreConflictError extends WorkerError {
  constructor(
    public readonly reason:
      | "active_name_collision"
      | "existing_workspace_path"
      | "expired_tombstone"
      | "parent_folder_deleted"
      | "stale_tombstone",
  ) {
    super(`File restore conflict: ${reason}`, "FILE_RESTORE_CONFLICT", 409);
    this.name = "FileRestoreConflictError";
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), reason: this.reason };
  }
}

export type ProjectFileRestoreConflictReason =
  | "active_name_collision"
  | "existing_workspace_path"
  | "parent_folder_deleted"
  | "durable_version_unavailable"
  | "expired_tombstone"
  | "stale_tombstone";

/**
 * An agent delete or restore whose inspected view went stale: the file or folder
 * changed after `list_project_tree` / `list_deleted_files` reported it.
 */
export class ProjectFileMutationError extends WorkerError {
  constructor(
    public readonly reason: ProjectFileRestoreConflictReason | "stale_fingerprint",
    message: string,
  ) {
    super(message, "PROJECT_FILE_MUTATION_CONFLICT", 409);
    this.name = "ProjectFileMutationError";
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), reason: this.reason };
  }
}
