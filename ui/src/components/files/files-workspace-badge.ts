import type { FilesViewMode } from "../../stores/files-view-store";

/** List view renders the badge inside ProjectFilesPanel; the shell owns grid. */
export function shouldShowWorkspaceNativeBadge(view: FilesViewMode, workspaceModelEnabled: boolean): boolean {
  return workspaceModelEnabled && view === "grid";
}
