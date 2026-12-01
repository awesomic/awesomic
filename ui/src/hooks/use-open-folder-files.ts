import { useEffect, useState } from "react";
import { type ListFilesParams, listAllFiles, type ProjectFile } from "@/api/files";
import type { FilesLocation } from "@/components/project/generated-file-tree";

const EMPTY_FILES: ProjectFile[] = [];

/**
 * The server query for exactly the files one Files location shows, or null
 * when that location is the whole project root (the catalog load already
 * streams that one in).
 */
export function openFolderListParams(
  projectId: string | null,
  location: FilesLocation | null,
): Omit<ListFilesParams, "cursor" | "limit"> | null {
  if (!projectId || location?.projectId !== projectId) return null;
  if (location.realFolderId === null && location.virtualPath.length === 0) return null;
  return {
    projectId,
    ...(location.realFolderId === null ? { rootOnly: true } : { folderId: location.realFolderId }),
    ...(location.virtualPath.length > 0 ? { pathPrefix: location.virtualPath.join("/") } : {}),
  };
}

/** Catalog rows first, then any open-folder row the catalog hasn't reached yet. */
export function mergeOpenFolderFiles(catalog: ProjectFile[], openFolder: readonly ProjectFile[]): ProjectFile[] {
  if (openFolder.length === 0) return catalog;
  const seen = new Set(catalog.map((file) => file.id));
  const missing = openFolder.filter((file) => !seen.has(file.id));
  return missing.length === 0 ? catalog : [...catalog, ...missing];
}

/**
 * While a big project's catalog is still paging in (newest first, one request
 * after another), a folder whose files are older than the first pages showed
 * "Loading project contents…" until the very last page arrived. This loads the
 * open folder on its own so it renders as soon as its own rows are back.
 *
 * Returns nothing once the catalog has settled: from then on the catalog is the
 * single source and stays authoritative for mutations.
 */
export function useOpenFolderFiles(
  projectId: string | null,
  location: FilesLocation | null,
  catalogSettled: boolean,
  enabled = true,
): readonly ProjectFile[] {
  const params = openFolderListParams(projectId, location);
  const key = params ? JSON.stringify(params) : null;
  const [loaded, setLoaded] = useState<{ key: string; files: ProjectFile[] } | null>(null);

  useEffect(() => {
    if (!enabled || catalogSettled || key === null) return;
    const request = JSON.parse(key) as Omit<ListFilesParams, "cursor" | "limit">;
    const controller = new AbortController();
    const publish = (files: readonly ProjectFile[]) => {
      if (!controller.signal.aborted) setLoaded({ key, files: [...files] });
    };
    listAllFiles(request, undefined, publish, { signal: controller.signal }).then(publish, () => {
      // Best effort: the full catalog load is still running and reports its own errors.
    });
    return () => controller.abort();
  }, [catalogSettled, enabled, key]);

  return enabled && !catalogSettled && loaded !== null && loaded.key === key ? loaded.files : EMPTY_FILES;
}
