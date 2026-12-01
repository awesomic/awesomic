import type { ProjectFile } from "@/api/files";
import type { CreateFolderInput, ProjectFolder } from "@/api/folders";
import { copyFileToFolder } from "@/lib/upload-file";

interface FolderTreeCopyContext {
  projectId: string;
  folders: ProjectFolder[];
  files: ProjectFile[];
  createFolder: (projectId: string, input: CreateFolderInput) => Promise<ProjectFolder>;
  /**
   * Used to undo a half-built copy: if any child fails, the folder we just
   * created is removed again (the backend delete also removes the files inside
   * it), so a mid-copy failure does not leave an empty "<name> (Copy)" behind.
   * Optional — without it a failure keeps the old litter-on-error behaviour.
   */
  deleteFolder?: (projectId: string, folderId: string) => Promise<void>;
}

/**
 * Recursively recreate a folder — its files and subfolders — under
 * `targetParentFolderId` (null = project root). There is no server-side
 * recursive copy, so we walk the cached folder/file snapshots and recreate the
 * subtree via `createFolder` + the download-and-reupload `copyFileToFolder`.
 * `topName` renames only the created top folder; descendants keep their names.
 * Returns the created top folder.
 */
export async function copyFolderTree(
  sourceFolderId: string,
  targetParentFolderId: string | null,
  ctx: FolderTreeCopyContext,
  topName?: string,
  visited: Set<string> = new Set(),
): Promise<ProjectFolder> {
  const { projectId, folders, files, createFolder } = ctx;
  const source = folders.find((f) => f.id === sourceFolderId);
  if (!source) throw new Error(`Folder ${sourceFolderId} not in cache`);
  // Guard against a corrupt/cyclic cache (a folder reachable as its own
  // descendant) so the recursion can't loop forever.
  if (visited.has(sourceFolderId)) return source;
  visited.add(sourceFolderId);
  const created = await createFolder(projectId, {
    name: topName ?? source.name,
    ...(targetParentFolderId !== null ? { parentFolderId: targetParentFolderId } : {}),
    ...(source.description ? { description: source.description } : {}),
  });
  try {
    for (const file of files) {
      if ((file.parentFolderId ?? null) === sourceFolderId && file.storagePath) {
        await copyFileToFolder(projectId, file, created.id);
      }
    }
    for (const sub of folders) {
      if ((sub.parentFolderId ?? null) === sourceFolderId) {
        await copyFolderTree(sub.id, created.id, ctx, undefined, visited);
      }
    }
  } catch (err) {
    await ctx.deleteFolder?.(projectId, created.id).catch(() => {});
    throw err;
  }
  return created;
}

/**
 * Duplicate a folder in place: a deep copy named "<name> (Copy)" lands next to
 * the original (same parent), carrying every file and subfolder.
 */
export function duplicateFolderInPlace(folderId: string, ctx: FolderTreeCopyContext): Promise<ProjectFolder> {
  const source = ctx.folders.find((f) => f.id === folderId);
  if (!source) throw new Error(`Folder ${folderId} not in cache`);
  return copyFolderTree(folderId, source.parentFolderId ?? null, ctx, `${source.name} (Copy)`);
}
