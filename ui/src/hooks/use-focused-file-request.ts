import { useEffect } from "react";
import type { ProjectFile } from "../api/files";
import { useFilesNavStore } from "../stores/files-nav-store";
import { type FilesViewMode, useFilesViewStore } from "../stores/files-view-store";

/**
 * Open the file a chat link asked Files to show (`useFilesNavStore().focusFile`),
 * in the Files view the user is looking at — the grid or the list. Files keeps a
 * visited view mounted behind `hidden`, so each view names itself (`view`) and
 * only the one matching the chosen view consumes the request; otherwise a hidden
 * view could take it and the visible one would never select the file. The request
 * waits for this project's catalog, then is consumed once: opened, or dropped when
 * the settled catalog no longer has that file. A view of another project leaves
 * it alone. `open` must be stable (a state setter).
 */
export function useFocusedFileRequest(
  projectId: string,
  view: FilesViewMode,
  files: readonly ProjectFile[],
  catalogSettled: boolean,
  open: (file: ProjectFile) => void,
): void {
  const focusedFile = useFilesNavStore((state) => state.focusedFile);
  const clearFocusedFile = useFilesNavStore((state) => state.clearFocusedFile);
  const active = useFilesViewStore((state) => state.view === view);
  useEffect(() => {
    if (!active || focusedFile?.projectId !== projectId) return;
    const file = files.find((candidate) => candidate.id === focusedFile.fileId);
    if (file) open(file);
    else if (!catalogSettled) return;
    clearFocusedFile();
  }, [active, catalogSettled, clearFocusedFile, files, focusedFile, open, projectId]);
}
