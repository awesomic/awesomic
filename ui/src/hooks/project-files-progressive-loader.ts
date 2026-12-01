import type { ProjectFile } from "../api/files";

export type ProjectFilesPageLoader = (
  params: { projectId: string },
  maxPages: number | undefined,
  onProgress: (files: readonly ProjectFile[]) => void,
  options?: { signal?: AbortSignal },
) => Promise<ProjectFile[]>;

export interface LoadProjectFilesProgressivelyInput {
  projectId: string;
  revealFirstPage: boolean;
  loadAllFiles: ProjectFilesPageLoader;
  signal?: AbortSignal;
  isCurrent: () => boolean;
  publishFirstPage: (files: ProjectFile[]) => void;
}

/**
 * Publishes one early non-empty page, then returns only a complete current
 * project catalog. Consumers keep partial data visibly non-authoritative until
 * the returned promise succeeds.
 */
export async function loadProjectFilesProgressively({
  projectId,
  revealFirstPage,
  loadAllFiles,
  signal,
  isCurrent,
  publishFirstPage,
}: LoadProjectFilesProgressivelyInput): Promise<ProjectFile[] | null> {
  let revealedFirstPage = false;
  const files = await loadAllFiles(
    { projectId },
    undefined,
    (partialFiles) => {
      if (!revealFirstPage || revealedFirstPage || partialFiles.length === 0 || !isCurrent()) return;
      revealedFirstPage = true;
      publishFirstPage([...partialFiles]);
    },
    signal ? { signal } : undefined,
  );
  return isCurrent() ? files : null;
}
