/**
 * "Download this selection as one .zip" — shared by the Files list view and the
 * canvas, which both expose the same bulk action from their own selection UI.
 *
 * The in-flight flag lives here rather than at each call site so a second click
 * cannot start a second archive build: the worker holds the whole archive in
 * memory while it packs it, and two concurrent builds double that peak.
 */

import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { downloadProjectFilesArchive } from "@/api/files";
import { describeProjectFilesError } from "@/lib/project-files-errors";

export interface ProjectFilesArchiveSelection {
  fileIds: readonly string[];
  folderIds: readonly string[];
}

export interface ProjectFilesArchiveDownload {
  /** True while the server is packing — the trigger should read "Preparing…". */
  isPreparing: boolean;
  downloadSelection: (selection: ProjectFilesArchiveSelection) => void;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function useProjectFilesArchiveDownload(projectId: string): ProjectFilesArchiveDownload {
  const [isPreparing, setIsPreparing] = useState(false);
  const inFlight = useRef(false);

  const downloadSelection = useCallback(
    (selection: ProjectFilesArchiveSelection) => {
      if (inFlight.current) return;
      const fileIds = [...selection.fileIds];
      const folderIds = [...selection.folderIds];
      if (fileIds.length === 0 && folderIds.length === 0) return;

      inFlight.current = true;
      setIsPreparing(true);
      void downloadProjectFilesArchive({ projectId, fileIds, folderIds })
        .then(({ fileCount, skippedCount }) => {
          // Silence on a clean run: the browser's own download indicator is the
          // confirmation. A partial result is the only outcome the user cannot
          // see, and `_skipped.txt` inside the archive names the missing rows
          // long after this toast is gone.
          if (skippedCount > 0) {
            toast.success(
              `Downloaded ${plural(fileCount, "file", "files")} — ${plural(skippedCount, "item", "items")} had nothing to download, see _skipped.txt in the archive`,
            );
          }
        })
        .catch((err: unknown) => {
          toast.error(`Couldn't download: ${describeProjectFilesError(err)}`);
        })
        .finally(() => {
          inFlight.current = false;
          setIsPreparing(false);
        });
    },
    [projectId],
  );

  return { isPreparing, downloadSelection };
}
