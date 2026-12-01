export const PROJECT_FILES_MCP_SERVER = "project_files";
export const PROJECT_FILES_PROXY_PREFIX = "/proxy/project-files";

export const PROJECT_FILE_SYNC_TOOL_NAMES = {
  listProjects: "list_available_projects",
  listFiles: "list_project_files",
  copyFiles: "copy_project_files",
} as const;

export type ProjectFileSyncAction = (typeof PROJECT_FILE_SYNC_TOOL_NAMES)[keyof typeof PROJECT_FILE_SYNC_TOOL_NAMES];

export const PROJECT_FILE_SYNC_ALLOWED_TOOLS: readonly string[] = Object.values(PROJECT_FILE_SYNC_TOOL_NAMES).map(
  (name) => `mcp__${PROJECT_FILES_MCP_SERVER}__${name}`,
);

export const PROJECT_FILE_ORGANIZE_TOOL_NAMES = {
  listTree: "list_project_tree",
  listDeletedFiles: "list_deleted_files",
  createFolder: "create_folder",
  moveFiles: "move_files",
  moveFolder: "move_folder",
  renameItem: "rename_item",
  deleteFile: "delete_file",
  restoreFile: "restore_file",
  deleteFolder: "delete_folder",
  restoreFolder: "restore_folder",
} as const;
/**
 * `list_project_tree` is the one READ-ONLY member of the organize tool set: it lists
 * the project's folders and files with their ids and fingerprints and mutates nothing.
 * Every agent needs it to map a project file the user names to the row it must act on,
 * so it belongs in `BASE_ALLOWED_TOOLS` rather than being scoped to `file-organizer`.
 * The mutating members (create / move / rename / delete / restore) stay declared per
 * agent, so a general turn cannot silently reshape the user's project file library.
 */
export const PROJECT_FILE_TREE_READ_ALLOWED_TOOLS: readonly string[] = [
  `mcp__${PROJECT_FILES_MCP_SERVER}__${PROJECT_FILE_ORGANIZE_TOOL_NAMES.listTree}`,
];

/**
 * `move_files` skip reason for a file whose name another file already holds in
 * the destination. A move back after a workspace mirror conflict that reports
 * it did not undo the move.
 */
export const MOVE_FILES_NAME_TAKEN_REASON = "name_taken";

export const PROJECT_FILE_INTERNAL_ACTION_NAMES = {
  prepareDeleteFile: "prepare_delete_file",
  commitDeleteFile: "commit_delete_file",
  prepareRestoreFile: "prepare_restore_file",
  commitRestoreFile: "commit_restore_file",
} as const;

export type ProjectFileOrganizeAction =
  (typeof PROJECT_FILE_ORGANIZE_TOOL_NAMES)[keyof typeof PROJECT_FILE_ORGANIZE_TOOL_NAMES];

export type ProjectFileInternalAction =
  (typeof PROJECT_FILE_INTERNAL_ACTION_NAMES)[keyof typeof PROJECT_FILE_INTERNAL_ACTION_NAMES];

export type ProjectFileBrokerAction = ProjectFileSyncAction | ProjectFileOrganizeAction | ProjectFileInternalAction;

export function isProjectFileSyncAction(value: unknown): value is ProjectFileSyncAction {
  return (
    typeof value === "string" && Object.values(PROJECT_FILE_SYNC_TOOL_NAMES).includes(value as ProjectFileSyncAction)
  );
}

export function isProjectFileOrganizeAction(value: unknown): value is ProjectFileOrganizeAction {
  return (
    typeof value === "string" &&
    Object.values(PROJECT_FILE_ORGANIZE_TOOL_NAMES).includes(value as ProjectFileOrganizeAction)
  );
}

export function isProjectFileBrokerAction(value: unknown): value is ProjectFileBrokerAction {
  return isProjectFileSyncAction(value) || isProjectFileOrganizeAction(value) || isProjectFileInternalAction(value);
}

export function isProjectFileInternalAction(value: unknown): value is ProjectFileInternalAction {
  return (
    typeof value === "string" &&
    Object.values(PROJECT_FILE_INTERNAL_ACTION_NAMES).includes(value as ProjectFileInternalAction)
  );
}

/**
 * How this turn's project tree relates to Files, derived on the server from the
 * project's workspace rollout state and whether the turn runs on the project
 * Drive. It decides which organize tools the project_files MCP server offers.
 *
 * - `files`: Files is the write authority; every organize tool works.
 * - `shared_tree_on_drive`: a migrated shared-workspace project (rollout state
 *   `enabled`) on its Drive. Migration 196's fence admits a write there only
 *   under the projection admission. The Files page takes it on the Drive
 *   (`withProjectWorkspaceMutationLease`), and so do folder delete/restore
 *   (`deleteProjectFolderTree`), but the agent's create/move/rename
 *   (`createProjectFolderForAgent`, `moveProjectFilesForAgent`,
 *   `moveProjectFolderForAgent`, `renameProjectItemForAgent`) write without it
 *   and without renaming on the Drive, so the fence refuses every such call.
 * - `shared_tree`: the same project off its Drive, where folder delete/restore
 *   are refused too.
 *
 * In both shared modes the agent's project tree IS the project: it creates,
 * moves and renames there with its shell and Files shows the result. Offering
 * a tool that can only answer 409 cost each such turn a refused call.
 */
export const PROJECT_FILES_TREE_MODES = ["files", "shared_tree_on_drive", "shared_tree"] as const;
export type ProjectFilesTreeMode = (typeof PROJECT_FILES_TREE_MODES)[number];

/** Env the host sets on the project_files MCP server; absent means `files`. */
export const PROJECT_FILES_TREE_MODE_ENV = "SOMIC_PROJECT_FILES_TREE_MODE";

/**
 * Absent is `files`, the long-standing behaviour. A present value that names no
 * known mode fails closed to `shared_tree`, the mode that offers the least.
 */
export function parseProjectFilesTreeMode(value: unknown): ProjectFilesTreeMode {
  if (value === undefined || value === null || value === "") return "files";
  return (PROJECT_FILES_TREE_MODES as readonly unknown[]).includes(value)
    ? (value as ProjectFilesTreeMode)
    : "shared_tree";
}

/**
 * The mode a turn runs in. `rolloutState` is `project_workspace_rollout_state.state`
 * (null without a row). The same fence also refuses every Files write while a
 * project is mid-migration (`quiescing`, `quiesced`, `applying`, `failed`) or
 * `applied` from a migration; those states are transient or exceptional, so
 * they stay `files` here and the fence's refusal remains the answer for them.
 */
export function projectFilesTreeMode(input: {
  rolloutState: string | null | undefined;
  projectOnDrive: boolean;
}): ProjectFilesTreeMode {
  if (input.rolloutState !== "enabled") return "files";
  return input.projectOnDrive ? "shared_tree_on_drive" : "shared_tree";
}

const PROJECT_FILE_PATH_WRITE_TOOLS: readonly ProjectFileOrganizeAction[] = [
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.createFolder,
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFiles,
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFolder,
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.renameItem,
];

const PROJECT_FILE_FOLDER_LIFECYCLE_TOOLS: readonly ProjectFileOrganizeAction[] = [
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.deleteFolder,
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.restoreFolder,
];

/** Organize tools a turn in `mode` is not offered, because the fence refuses every call to them there. */
export function withheldProjectFileOrganizeTools(mode: ProjectFilesTreeMode): readonly ProjectFileOrganizeAction[] {
  switch (mode) {
    case "files":
      return [];
    case "shared_tree_on_drive":
      return PROJECT_FILE_PATH_WRITE_TOOLS;
    case "shared_tree":
      return [...PROJECT_FILE_PATH_WRITE_TOOLS, ...PROJECT_FILE_FOLDER_LIFECYCLE_TOOLS];
  }
}

/**
 * Removes the withheld organize tools from an MCP server before it connects,
 * so its `tools/list` — what every provider hands its model — never offers them.
 */
export function withholdProjectFileOrganizeTools(
  registered: ReadonlyMap<ProjectFileOrganizeAction, { remove(): void }>,
  mode: ProjectFilesTreeMode,
): void {
  for (const name of withheldProjectFileOrganizeTools(mode)) registered.get(name)?.remove();
}
