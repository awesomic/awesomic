import type { ProjectFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";

export type ProjectListSelectableKind = "folder" | "file";

export interface ProjectListSelectionItem {
  kind: ProjectListSelectableKind;
  id: string;
}

export interface ProjectListDeletePlanInput {
  folders: readonly ProjectFolder[];
  files: readonly ProjectFile[];
  selectedItemKeys: ReadonlySet<string>;
  /** False where folder deletion is refused — a shared-workspace project, which
   *  accepts a file delete but no mutation that moves a path. Selected folders
   *  are then left out of the plan entirely, and the files inside them stay
   *  deletable in their own right rather than being folded into a folder
   *  deletion that cannot happen. Defaults to true. */
  canDeleteFolders?: boolean;
}

export interface ProjectListDeletePlan {
  folderIds: string[];
  fileIds: string[];
  selectedCount: number;
  deleteCount: number;
}

export function projectListSelectionKey(kind: ProjectListSelectableKind, id: string): string {
  return `${kind}:${id}`;
}

export function parseProjectListSelectionKey(key: string): ProjectListSelectionItem | null {
  const separator = key.indexOf(":");
  if (separator === -1) return null;
  const kind = key.slice(0, separator);
  const id = key.slice(separator + 1);
  if ((kind === "folder" || kind === "file") && id) return { kind, id };
  return null;
}

export async function executeProjectListDeletePlan(
  plan: ProjectListDeletePlan,
  deleteFile: (fileId: string) => Promise<boolean>,
  deleteFolder: (folderId: string) => void | boolean | Promise<void | boolean>,
): Promise<Set<string>> {
  const removedKeys = new Set<string>();
  for (const fileId of plan.fileIds) {
    // Let a rate-limited request finish its server-directed wait before the
    // next file consumes the same mutation window.
    try {
      if (await deleteFile(fileId)) removedKeys.add(projectListSelectionKey("file", fileId));
    } catch {
      // The caller reports the error; leave this file selected for retry.
    }
  }
  for (const folderId of plan.folderIds) {
    try {
      if ((await deleteFolder(folderId)) !== false) {
        removedKeys.add(projectListSelectionKey("folder", folderId));
      }
    } catch {
      // The caller reports the error; leave this folder selected for retry.
    }
  }
  return removedKeys;
}

export function withoutProjectListSelectionKeys(
  current: ReadonlySet<string>,
  removedKeys: ReadonlySet<string>,
): Set<string> {
  const next = new Set(current);
  for (const key of removedKeys) next.delete(key);
  return next;
}

export function buildProjectListDeletePlan({
  folders,
  files,
  selectedItemKeys,
  canDeleteFolders = true,
}: ProjectListDeletePlanInput): ProjectListDeletePlan {
  const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
  const filesById = new Map(files.map((file) => [file.id, file]));
  const selectedFolderIds = new Set<string>();
  const selectedFileIds = new Set<string>();

  for (const key of selectedItemKeys) {
    const item = parseProjectListSelectionKey(key);
    if (!item) continue;
    if (canDeleteFolders && item.kind === "folder" && foldersById.has(item.id)) selectedFolderIds.add(item.id);
    if (item.kind === "file" && filesById.has(item.id)) selectedFileIds.add(item.id);
  }

  const folderIds = folders
    .filter(
      (folder) =>
        selectedFolderIds.has(folder.id) && !hasSelectedAncestorFolder(folder, foldersById, selectedFolderIds),
    )
    .map((folder) => folder.id);
  const fileIds = files
    .filter((file) => selectedFileIds.has(file.id) && !hasSelectedAncestorFolder(file, foldersById, selectedFolderIds))
    .map((file) => file.id);

  return {
    folderIds,
    fileIds,
    selectedCount: selectedFolderIds.size + selectedFileIds.size,
    deleteCount: folderIds.length + fileIds.length,
  };
}

function hasSelectedAncestorFolder(
  item: ProjectFolder | ProjectFile,
  foldersById: ReadonlyMap<string, ProjectFolder>,
  selectedFolderIds: ReadonlySet<string>,
): boolean {
  const seen = new Set<string>();
  let cursor = item.parentFolderId;

  while (cursor && !seen.has(cursor)) {
    if (selectedFolderIds.has(cursor)) return true;
    seen.add(cursor);
    cursor = foldersById.get(cursor)?.parentFolderId ?? null;
  }

  return false;
}
