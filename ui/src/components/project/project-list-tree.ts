import type { ProjectFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import {
  buildGeneratedFileTreeProjection,
  buildGeneratedVirtualFolderId,
  type FilesLocation,
  type GeneratedFileTreeChild,
  type GeneratedFileTreeChildComparator,
  type GeneratedVirtualFolder,
  parseGeneratedFilePath,
} from "./generated-file-tree";

export type ProjectListTreeRow =
  | {
      kind: "folder";
      folder: ProjectFolder;
      depth: number;
      expanded: boolean;
      hasChildren: boolean;
    }
  | {
      kind: "virtual_folder";
      id: string;
      name: string;
      location: FilesLocation;
      depth: number;
      expanded: boolean;
      hasChildren: true;
    }
  | {
      kind: "file";
      file: ProjectFile;
      depth: number;
      displayName: string;
    }
  | {
      kind: "pending_generation";
      generation: ProjectListPendingGeneration;
      depth: number;
    }
  | {
      kind: "empty";
      folderId: string;
      depth: number;
    };

export interface ProjectListPendingGeneration {
  id: string;
  title: string | null;
  brief: string;
  status: string;
  updatedAt: string;
}

/** Uniform compact (Finder-style) row height for every row kind. */
const PROJECT_LIST_ROW_HEIGHT = 34;
export function estimateProjectListRowHeight(_row: ProjectListTreeRow): number {
  return PROJECT_LIST_ROW_HEIGHT;
}

export function foldersInFolder(folders: readonly ProjectFolder[], currentFolderId: string | null): ProjectFolder[] {
  return folders.filter((folder) => (folder.parentFolderId ?? null) === currentFolderId);
}

export function filesInFolder(files: readonly ProjectFile[], currentFolderId: string | null): ProjectFile[] {
  return files.filter((file) => (file.parentFolderId ?? null) === currentFolderId);
}

export function sortProjectFilesNewestFirst(files: readonly ProjectFile[]): ProjectFile[] {
  return [...files].sort((a, b) => {
    const time = b.updatedAt.localeCompare(a.updatedAt);
    return time !== 0 ? time : b.id.localeCompare(a.id);
  });
}

export function projectListFileDisplayName(name: string): string {
  const parts = parseGeneratedFilePath(name);
  return parts?.at(-1) ?? name;
}

export function canRenameProjectListFileName(name: string): boolean {
  return !name.includes("/") && !name.includes("\\");
}

export function buildProjectListVirtualFolderIds(files: readonly ProjectFile[]): Set<string> {
  const ids = new Set<string>();
  for (const file of files) {
    const parts = parseGeneratedFilePath(file.name);
    if (!parts) continue;
    const folderParts = parts.slice(0, -1);
    for (let length = 1; length <= folderParts.length; length += 1) {
      const location = {
        projectId: file.projectId,
        realFolderId: file.parentFolderId ?? null,
        virtualPath: [],
      };
      ids.add(buildGeneratedVirtualFolderId(location, folderParts.slice(0, length)));
    }
  }
  return ids;
}

export function buildProjectListTreeRows(
  folders: readonly ProjectFolder[],
  files: readonly ProjectFile[],
  expandedFolderIds: ReadonlySet<string>,
  pendingGenerations: readonly ProjectListPendingGeneration[] = [],
  location?: FilesLocation,
  compareChildren?: GeneratedFileTreeChildComparator | undefined,
): ProjectListTreeRow[] {
  const rows: ProjectListTreeRow[] = [];
  const seen = new Set<string>();
  const projectId = location?.projectId ?? folders[0]?.projectId ?? files[0]?.projectId ?? "";
  const rootLocation =
    location ??
    ({
      projectId,
      realFolderId: null,
      virtualPath: [],
    } satisfies FilesLocation);

  const visitVirtualFolder = (folder: GeneratedVirtualFolder, depth: number) => {
    const expanded = expandedFolderIds.has(folder.id);
    rows.push({
      kind: "virtual_folder",
      id: folder.id,
      name: folder.label,
      location: folder.location,
      depth,
      expanded,
      hasChildren: true,
    });
    if (expanded) appendChildren(folder.children, depth + 1);
  };

  const visitFolder = (folder: ProjectFolder, depth: number) => {
    if (seen.has(folder.id)) return;
    seen.add(folder.id);
    const projection = buildGeneratedFileTreeProjection({
      location: { projectId, realFolderId: folder.id, virtualPath: [] },
      folders,
      files,
      compareChildren,
    });
    const expanded = expandedFolderIds.has(folder.id);
    const hasChildren = projection.children.length > 0;
    rows.push({ kind: "folder", folder, depth, expanded, hasChildren });
    if (!expanded) return;
    if (!hasChildren) {
      rows.push({ kind: "empty", folderId: folder.id, depth: depth + 1 });
      return;
    }
    appendChildren(projection.children, depth + 1);
  };

  function appendChildren(children: readonly GeneratedFileTreeChild[], depth: number) {
    for (const child of children) {
      if (child.kind === "real_folder") visitFolder(child.folder, depth);
      else if (child.kind === "virtual_folder") visitVirtualFolder(child, depth);
      else rows.push({ kind: "file", file: child.file, displayName: child.displayName, depth });
    }
  }

  const projection = buildGeneratedFileTreeProjection({ location: rootLocation, folders, files, compareChildren });
  for (const generation of pendingGenerations) rows.push({ kind: "pending_generation", generation, depth: 0 });
  appendChildren(projection.children, 0);

  return rows;
}

export function buildFolderTrail(folders: readonly ProjectFolder[], folderId: string | null): ProjectFolder[] {
  if (!folderId) return [];
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const trail: ProjectFolder[] = [];
  const seen = new Set<string>();
  let cursor: string | null = folderId;

  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const folder = byId.get(cursor);
    if (!folder) break;
    trail.unshift(folder);
    cursor = folder.parentFolderId;
  }

  return trail;
}

export function isDescendantFolder(
  folders: readonly ProjectFolder[],
  targetParentFolderId: string,
  draggedFolderId: string,
): boolean {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const seen = new Set<string>();
  let cursor: string | null = targetParentFolderId;

  while (cursor && !seen.has(cursor)) {
    if (cursor === draggedFolderId) return true;
    seen.add(cursor);
    cursor = byId.get(cursor)?.parentFolderId ?? null;
  }

  return false;
}

export function canMoveFolder(
  folders: readonly ProjectFolder[],
  folderId: string,
  targetParentFolderId: string | null,
): boolean {
  if (folderId === targetParentFolderId) return false;
  const folder = folders.find((item) => item.id === folderId);
  if (!folder) return false;
  if ((folder.parentFolderId ?? null) === (targetParentFolderId ?? null)) return false;
  if (!targetParentFolderId) return true;
  return !isDescendantFolder(folders, targetParentFolderId, folderId);
}
