import { useCallback, useEffect, useRef } from "react";
import { toast } from "sonner";
import type { ProjectFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import { indexProjectFilesByPath } from "@/lib/project-file-path";
import type { ProjectLinkRef } from "@/lib/project-html-asset-ref";
import { resolveProjectPath } from "@/lib/project-path-resolver";
import { useFilesNavStore } from "@/stores/files-nav-store";
import { useFoldersStore } from "@/stores/folders-store";

const EMPTY_FOLDERS: readonly ProjectFolder[] = [];

/**
 * Opens what a document in the Files preview links to: a file opens in the same
 * preview, a folder opens in Files and `onFolderOpened` lets the preview step aside.
 * A file is found by the same path rule the document's links resolve with (the
 * catalog's `indexProjectFilesByPath`, which knows stamped paths); anything else
 * is asked of Files. Only the latest click wins, and none after the preview closes.
 */
export function useProjectLinkOpener(
  projectId: string,
  files: readonly ProjectFile[],
  onFolderOpened?: () => void,
): (target: ProjectLinkRef) => void {
  const focusFile = useFilesNavStore((state) => state.focusFile);
  const navigateToVirtualPath = useFilesNavStore((state) => state.navigateToVirtualPath);
  const folders = useFoldersStore((state) => state.byProject[projectId]) ?? EMPTY_FOLDERS;
  // Read at click time, so a host's inline close handler or a catalog refresh does not re-render the document.
  const latest = useRef({ files, folders, onFolderOpened });
  latest.current = { files, folders, onFolderOpened };
  const requestRef = useRef(0);
  // Closing the preview (the host passes no project then) or unmounting drops a lookup still answering.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a changed project is what ends the earlier lookups.
  useEffect(
    () => () => {
      requestRef.current += 1;
    },
    [projectId],
  );
  return useCallback(
    (target: ProjectLinkRef) => {
      requestRef.current += 1;
      const request = requestRef.current;
      const file = target.folder
        ? null
        : indexProjectFilesByPath(latest.current.files, latest.current.folders).get(target.path);
      if (file) {
        focusFile(projectId, file.id);
        return;
      }
      void resolveProjectPath(projectId, target.path)
        .then((resolved) => {
          if (request !== requestRef.current) return;
          if (resolved.kind === "missing") {
            toast.error(`Couldn't find ${target.path} in this project`);
            return;
          }
          navigateToVirtualPath(projectId, resolved.location.realFolderId, resolved.location.virtualPath);
          if (resolved.kind === "file") focusFile(projectId, resolved.file.id);
          else latest.current.onFolderOpened?.();
        })
        .catch(() => {
          if (request === requestRef.current) toast.error(`Couldn't open ${target.path}`);
        });
    },
    [focusFile, navigateToVirtualPath, projectId],
  );
}
