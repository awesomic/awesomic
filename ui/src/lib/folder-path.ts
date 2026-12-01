import type { ProjectFolder } from "@/api/folders";

// "Grandparent / Parent / Name" — the full path so a nested folder in a flat
// Move-to list reads as a real, locatable destination instead of looking like a
// phantom the user can't see at the current level (§27 review #4B).
export function buildFolderPathLabel(folder: ProjectFolder, folders: readonly ProjectFolder[]): string {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const parts: string[] = [folder.name];
  let parentId = folder.parentFolderId;
  // Bounded walk guards against any accidental parent cycle in the data.
  for (let i = 0; parentId && i <= folders.length; i++) {
    const parent = byId.get(parentId);
    if (!parent) break;
    parts.unshift(parent.name);
    parentId = parent.parentFolderId;
  }
  return parts.join(" / ");
}

/**
 * Every folder's project-relative path, keyed by folder id — the client mirror
 * of `FOLDER_PATHS_CTE` / `loadProjectFolderPaths` in
 * `worker-engine/src/project-files/project-file-path.ts`.
 *
 * Built downward from the roots, exactly like the recursive CTE: a folder whose
 * parent row is missing or soft-deleted is unreachable and gets NO path, so a
 * file under it falls back to its `metadata.sourcePath` stamp instead of
 * resolving against a truncated path. Any depth resolves, and a folder already
 * assigned a path is never revisited, so a cycle in the cached data cannot hang
 * the walk.
 *
 * Path space, not display space — the separator is `/`. For the human-readable
 * "Grandparent / Parent / Name" label, use `buildFolderPathLabel`.
 */
export function buildFolderPathsById(folders: readonly ProjectFolder[]): Map<string, string> {
  const childrenByParent = new Map<string | null, ProjectFolder[]>();
  for (const folder of folders) {
    if (folder.deletedAt) continue;
    const siblings = childrenByParent.get(folder.parentFolderId) ?? [];
    siblings.push(folder);
    childrenByParent.set(folder.parentFolderId, siblings);
  }

  // An explicit stack, not recursion, so a chain thousands of folders deep
  // cannot overflow the call stack. Children are pushed in reverse so they pop
  // in sibling order, which keeps the same depth-first order as a recursive walk.
  const paths = new Map<string, string>();
  const stack: Array<{ folder: ProjectFolder; prefix: string }> = [];
  const pushChildren = (parentId: string | null, prefix: string): void => {
    const children = childrenByParent.get(parentId) ?? [];
    for (const child of children.slice().reverse()) stack.push({ folder: child, prefix });
  };
  pushChildren(null, "");
  for (let next = stack.pop(); next; next = stack.pop()) {
    const { folder, prefix } = next;
    if (paths.has(folder.id)) continue;
    const path = prefix ? `${prefix}/${folder.name}` : folder.name;
    paths.set(folder.id, path);
    pushChildren(folder.id, path);
  }
  return paths;
}
