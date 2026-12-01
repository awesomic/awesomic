import { FILES_LIST_PAGE_SIZE, listFiles, type ProjectFile } from "../api/files";
import { listChildFolders } from "../api/folders";
import type { FilesLocation } from "../components/project/generated-file-tree";
import { openFolderListParams } from "../hooks/use-open-folder-files";

/** Paged exact-file search bound; past it a tap reports "File not found". */
const MAX_FILE_LOOKUP_PAGES = 3;

export type ProjectPathTarget =
  | { kind: "file"; file: ProjectFile; location: FilesLocation }
  | { kind: "folder"; location: FilesLocation }
  | { kind: "missing" };

interface ProjectPathCache {
  pending: Map<string, Promise<ProjectPathTarget>>;
  targets: Map<string, ProjectPathTarget>;
}

const projectCaches = new Map<string, ProjectPathCache>();

function cacheFor(projectId: string): ProjectPathCache {
  let cache = projectCaches.get(projectId);
  if (!cache) {
    cache = { pending: new Map(), targets: new Map() };
    projectCaches.set(projectId, cache);
  }
  return cache;
}

function validSegments(path: string): string[] | null {
  const segments = path.split("/");
  return path && !segments.some((segment) => !segment || segment === "." || segment === ".." || segment.includes("\\"))
    ? segments
    : null;
}

async function resolveUncached(projectId: string, path: string): Promise<ProjectPathTarget> {
  const segments = validSegments(path);
  if (!segments) return { kind: "missing" };

  let realFolderId: string | null = null;
  let matched = 0;
  while (matched < segments.length) {
    const children = await listChildFolders(projectId, realFolderId);
    const child = children.find((folder) => folder.name === segments[matched]);
    if (!child) break;
    realFolderId = child.id;
    matched += 1;
  }

  if (matched === segments.length) {
    return { kind: "folder", location: { projectId, realFolderId, virtualPath: [] } };
  }

  const remaining = segments.slice(matched);
  const remainingPath = remaining.join("/");
  const virtualPath = remaining.slice(0, -1);
  const location = { projectId, realFolderId, virtualPath } satisfies FilesLocation;
  // A virtual folder answers from one row: any name under `<remaining>/`.
  const folderLocation = { projectId, realFolderId, virtualPath: remaining } satisfies FilesLocation;
  const folderParams = openFolderListParams(projectId, folderLocation) ?? { projectId, rootOnly: true };
  const folderProbe = await listFiles({ ...folderParams, limit: 1 });
  if (folderProbe.files.length > 0) return { kind: "folder", location: folderLocation };

  const baseParams = openFolderListParams(projectId, location) ?? { projectId, rootOnly: true };
  // Rows whose name contains the remaining path, at most a few pages so a tap stays cheap.
  const files: ProjectFile[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    if (pages === MAX_FILE_LOOKUP_PAGES) {
      console.warn("[project-path-resolver] file lookup stopped after page cap", { pages });
      return { kind: "missing" };
    }
    const page: { files: ProjectFile[]; nextCursor: string | null } = await listFiles({
      ...baseParams,
      q: remainingPath,
      limit: FILES_LIST_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    if (page.nextCursor && page.nextCursor === cursor) throw new Error("files_pagination_cursor_repeated");
    files.push(...page.files);
    cursor = page.nextCursor;
    pages += 1;
  } while (cursor);
  // Root rows located only by metadata.sourcePath are not matched: this walk follows the names Files shows.
  const exactFiles = files.filter((candidate) => candidate.name === remainingPath);
  const [file] = exactFiles;
  if (file && exactFiles.length === 1) return { kind: "file", file, location };
  return { kind: "missing" };
}

function waitForTarget(
  pending: Promise<ProjectPathTarget>,
  signal: AbortSignal | undefined,
): Promise<ProjectPathTarget> {
  if (!signal) return pending;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    pending.then(
      (target) => {
        signal.removeEventListener("abort", abort);
        resolve(target);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

export async function resolveProjectPath(
  projectId: string,
  path: string,
  options?: { signal?: AbortSignal },
): Promise<ProjectPathTarget> {
  const cache = cacheFor(projectId);
  const existing = cache.pending.get(path);
  if (existing) return waitForTarget(existing, options?.signal);
  const pending = resolveUncached(projectId, path).then(
    (target) => {
      cache.pending.delete(path);
      cache.targets.set(path, target);
      return target;
    },
    (error) => {
      cache.pending.delete(path);
      cache.targets.delete(path);
      throw error;
    },
  );
  cache.pending.set(path, pending);
  return waitForTarget(pending, options?.signal);
}

export function peekProjectPath(projectId: string, path: string): ProjectPathTarget | undefined {
  return projectCaches.get(projectId)?.targets.get(path);
}

export function clearProjectPathCache(projectId: string): void {
  projectCaches.delete(projectId);
}
