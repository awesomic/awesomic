/**
 * A project file's full project-relative path, on the client.
 *
 * MIRROR of `worker-engine/src/project-files/project-file-path.ts`
 * `resolveProjectFilePathEntry`, never a second rule: the live folder chain is
 * the only authoritative source (a folder rename updates it automatically), the
 * `metadata.sourcePath` stamp only answers for rows with no resolvable folder,
 * and the bare name preserves legacy rows that store the whole slash path in
 * `name` with `parentFolderId = null`.
 *
 * Letting the stamp win over the chain would resolve every stamped file under a
 * renamed folder to its old path.
 *
 * Pure, no IO.
 */

import type { ProjectFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import { buildFolderPathsById } from "./folder-path";

/**
 * Which source answered for a file's path. Rank order is the precedence in
 * `resolveProjectFilePathEntry`: live folder structure outranks a write-time
 * stamp, which outranks a legacy slash-in-name row.
 */
export const PROJECT_FILE_PATH_SOURCE_RANK = { folder_chain: 0, source_path: 1, name: 2 } as const;

type ProjectFilePathSource = keyof typeof PROJECT_FILE_PATH_SOURCE_RANK;

interface ResolvedProjectFilePath {
  path: string;
  source: ProjectFilePathSource;
}

export function projectFilePath(file: ProjectFile, folderPaths: ReadonlyMap<string, string>): ResolvedProjectFilePath {
  if (file.parentFolderId !== null) {
    const folderPath = folderPaths.get(file.parentFolderId);
    if (folderPath) return { path: `${folderPath}/${file.name}`, source: "folder_chain" };
  }
  const sourcePath = file.metadata?.sourcePath;
  if (typeof sourcePath === "string" && sourcePath.length > 0) return { path: sourcePath, source: "source_path" };
  return { path: file.name, source: "name" };
}

/**
 * Every live project file by its full path, so a caller can ask "does this
 * project have a file at `site/index.html`, and which row is it?".
 *
 * Soft-deleted rows and `link` rows (an external URL, no bytes at a path) are
 * left out. When two rows claim one path, the stronger source wins, so a live
 * folder-chain path is never shadowed by another row's stale stamp. Two rows
 * with different bytes claiming a path at the same rank map to `null`: the path
 * exists, but no single row is it — the same ambiguity rule as
 * `resolveProjectFileForHtmlRef`.
 */
export function indexProjectFilesByPath(
  files: readonly ProjectFile[],
  folders: readonly ProjectFolder[],
): ReadonlyMap<string, ProjectFile | null> {
  const folderPaths = buildFolderPathsById(folders);
  const best = new Map<string, { file: ProjectFile; rank: number; ambiguous: boolean }>();
  for (const file of files) {
    if (file.deletedAt || file.kind === "link") continue;
    const resolved = projectFilePath(file, folderPaths);
    const rank = PROJECT_FILE_PATH_SOURCE_RANK[resolved.source];
    const current = best.get(resolved.path);
    if (!current || rank < current.rank) best.set(resolved.path, { file, rank, ambiguous: false });
    else if (rank === current.rank && file.storagePath !== current.file.storagePath) current.ambiguous = true;
  }
  return new Map([...best].map(([path, entry]) => [path, entry.ambiguous ? null : entry.file]));
}

/**
 * Every folder path the project implies: its real folders, plus each parent of
 * a file's path — whether that path came from the folder chain, the stamp, or a
 * slash-in-name row Files shows as virtual folders. A path outside this set is
 * not a folder; a path inside it is a cheap candidate for the exact Files check.
 */
export function projectFolderPaths(
  files: readonly ProjectFile[],
  folders: readonly ProjectFolder[],
): ReadonlySet<string> {
  const folderPaths = buildFolderPathsById(folders);
  const paths = new Set(folderPaths.values());
  const addParents = (path: string) => {
    const segments = path.split("/");
    for (let length = 1; length < segments.length; length += 1) paths.add(segments.slice(0, length).join("/"));
  };
  for (const file of files) {
    if (file.deletedAt) continue;
    addParents(projectFilePath(file, folderPaths).path);
    const parent = file.parentFolderId ? folderPaths.get(file.parentFolderId) : undefined;
    addParents(parent ? `${parent}/${file.name}` : file.name);
  }
  return paths;
}
