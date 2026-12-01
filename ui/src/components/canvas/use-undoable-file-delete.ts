import { type Dispatch, type RefObject, type SetStateAction, useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import type { CanvasItem } from "../../api/canvas";
import { deleteFile, listAllFiles, type ProjectFile, restoreFile } from "../../api/files";
import { clearProjectPathCache } from "../../lib/project-path-resolver";

export interface DeletedProjectFileReceipt {
  file: ProjectFile;
  deletedAt: string;
}

interface RestoreDeletedFileReceiptsResult {
  restored: ProjectFile[];
  failed: number;
}

export async function restoreDeletedFileReceipts(
  deletedFiles: readonly DeletedProjectFileReceipt[],
  restore: typeof restoreFile = restoreFile,
): Promise<RestoreDeletedFileReceiptsResult> {
  const restored: ProjectFile[] = [];
  let failed = 0;
  for (const deleted of deletedFiles) {
    try {
      restored.push(await restore(deleted.file.id, deleted.deletedAt));
    } catch {
      failed += 1;
    }
  }
  return { restored, failed };
}

interface UseUndoableFileDeleteOptions {
  projectId: string;
  canEdit: boolean;
  currentProjectIdRef: RefObject<string>;
  filePendingDelete: ProjectFile | null;
  setFilePendingDelete: Dispatch<SetStateAction<ProjectFile | null>>;
  openFile: ProjectFile | null;
  setOpenFile: Dispatch<SetStateAction<ProjectFile | null>>;
  canvasItems: CanvasItem[];
  setCanvasItems: Dispatch<SetStateAction<CanvasItem[]>>;
  setFiles: Dispatch<SetStateAction<ProjectFile[]>>;
  beginLocationMutation: () => void;
  endLocationMutation: () => void;
  deleteFolder: (projectId: string, folderId: string) => Promise<void>;
  fetchFolders: (projectId: string) => Promise<void>;
  clearSelection: () => void;
  onFilesChanged?: (() => void | Promise<void>) | undefined;
  onSelectedFileChange?: ((file: ProjectFile | null) => void) | undefined;
}

/**
 * Owns the Project Canvas delete lifecycle: optimistic removal, durable
 * receipts, project-switch guards, partial-failure reconciliation, and Undo.
 */
export function useUndoableFileDelete({
  projectId,
  canEdit,
  currentProjectIdRef,
  filePendingDelete,
  setFilePendingDelete,
  openFile,
  setOpenFile,
  canvasItems,
  setCanvasItems,
  setFiles,
  beginLocationMutation,
  endLocationMutation,
  deleteFolder,
  fetchFolders,
  clearSelection,
  onFilesChanged,
  onSelectedFileChange,
}: UseUndoableFileDeleteOptions) {
  const [deleteFileBusy, setDeleteFileBusy] = useState(false);
  const bulkDeleteBusyRef = useRef(false);
  const resetDeleteFileBusy = useCallback(() => setDeleteFileBusy(false), []);

  const isCurrentProject = useCallback(
    (mutationProjectId: string) => currentProjectIdRef.current === mutationProjectId,
    [currentProjectIdRef],
  );

  const restoreOne = useCallback(
    async (fileId: string, expectedDeletedAt: string, mutationProjectId: string) => {
      if (!isCurrentProject(mutationProjectId)) return;
      try {
        const restored = await restoreFile(fileId, expectedDeletedAt);
        clearProjectPathCache(mutationProjectId);
        if (!isCurrentProject(mutationProjectId)) return;
        setFiles((current) => [restored, ...current.filter((item) => item.id !== restored.id)]);
        onFilesChanged?.();
        toast.success(`Restored "${restored.name}"`);
      } catch (error) {
        if (!isCurrentProject(mutationProjectId)) return;
        toast.error(`Couldn't restore file: ${error instanceof Error ? error.message : "unknown"}`);
      }
    },
    [isCurrentProject, onFilesChanged, setFiles],
  );

  const handleConfirmDeleteFile = useCallback(async () => {
    const file = filePendingDelete;
    if (!file || deleteFileBusy || bulkDeleteBusyRef.current) return;
    const mutationProjectId = projectId;
    const wasOpen = openFile?.id === file.id;
    beginLocationMutation();
    setDeleteFileBusy(true);
    setFiles((current) => current.filter((item) => item.id !== file.id));
    if (wasOpen) {
      setOpenFile(null);
      onSelectedFileChange?.(null);
    }
    try {
      const receipt = await deleteFile(file.id);
      clearProjectPathCache(mutationProjectId);
      if (!isCurrentProject(mutationProjectId)) return;
      setFilePendingDelete(null);
      onFilesChanged?.();
      toast.success(`Deleted "${file.name}"`, {
        action: {
          label: "Undo",
          onClick: () => {
            if (!isCurrentProject(mutationProjectId)) {
              toast.error("Undo is no longer available after switching projects");
              return;
            }
            void restoreOne(file.id, receipt.deletedAt, mutationProjectId);
          },
        },
      });
    } catch (error) {
      if (!isCurrentProject(mutationProjectId)) return;
      setFiles((current) => [file, ...current.filter((item) => item.id !== file.id)]);
      if (wasOpen) {
        setOpenFile(file);
        onSelectedFileChange?.(file);
      }
      toast.error(`Couldn't delete file: ${error instanceof Error ? error.message : "unknown"}`);
    } finally {
      endLocationMutation();
      setDeleteFileBusy(false);
    }
  }, [
    beginLocationMutation,
    deleteFileBusy,
    endLocationMutation,
    filePendingDelete,
    isCurrentProject,
    onFilesChanged,
    onSelectedFileChange,
    openFile,
    projectId,
    restoreOne,
    setFilePendingDelete,
    setFiles,
    setOpenFile,
  ]);

  const handleDeleteSelection = useCallback(
    async (filesToDelete: ProjectFile[], folderIdsToDelete: string[]) => {
      if (
        !canEdit ||
        deleteFileBusy ||
        bulkDeleteBusyRef.current ||
        (filesToDelete.length === 0 && folderIdsToDelete.length === 0)
      )
        return;
      bulkDeleteBusyRef.current = true;
      setDeleteFileBusy(true);
      const progressToast = toast.loading("Deleting selected items…");
      const mutationProjectId = projectId;
      beginLocationMutation();
      const fileIds = new Set(filesToDelete.map((file) => file.id));
      const folderIdSet = new Set(folderIdsToDelete);
      const removedFolderItems = canvasItems.filter(
        (item) => item.itemKind === "folder" && folderIdSet.has(item.itemId),
      );
      setFiles((current) => current.filter((file) => !fileIds.has(file.id)));
      setCanvasItems((current) =>
        current.filter((item) => !(item.itemKind === "folder" && folderIdSet.has(item.itemId))),
      );
      if (openFile && fileIds.has(openFile.id)) {
        setOpenFile(null);
        onSelectedFileChange?.(null);
      }
      clearSelection();

      const deletedFiles: DeletedProjectFileReceipt[] = [];
      const failedFiles: ProjectFile[] = [];
      const failedFolderIds = new Set<string>();
      for (const file of filesToDelete) {
        try {
          const receipt = await deleteFile(file.id);
          deletedFiles.push({ file, deletedAt: receipt.deletedAt });
        } catch {
          failedFiles.push(file);
        }
      }
      for (const folderId of folderIdsToDelete) {
        try {
          await deleteFolder(mutationProjectId, folderId);
        } catch {
          failedFolderIds.add(folderId);
        }
      }

      try {
        if (deletedFiles.length > 0) clearProjectPathCache(mutationProjectId);
        if (!isCurrentProject(mutationProjectId)) return;
        if (failedFiles.length > 0) {
          const failedIds = new Set(failedFiles.map((file) => file.id));
          setFiles((current) => [...failedFiles, ...current.filter((file) => !failedIds.has(file.id))]);
          if (openFile && failedIds.has(openFile.id)) {
            setOpenFile(openFile);
            onSelectedFileChange?.(openFile);
          }
        }
        if (failedFolderIds.size > 0) {
          setCanvasItems((current) => [
            ...removedFolderItems.filter((item) => failedFolderIds.has(item.itemId)),
            ...current.filter((item) => !failedFolderIds.has(item.itemId)),
          ]);
        }

        const allFiles = await listAllFiles({ projectId: mutationProjectId }).catch(() => null);
        if (allFiles && isCurrentProject(mutationProjectId)) setFiles(allFiles);
        await fetchFolders(mutationProjectId).catch(() => undefined);
        if (!isCurrentProject(mutationProjectId)) return;
        onFilesChanged?.();

        const total = filesToDelete.length + folderIdsToDelete.length;
        const failed = failedFiles.length + failedFolderIds.size;
        const succeeded = total - failed;
        const undoAction =
          deletedFiles.length > 0
            ? {
                label: "Undo files",
                onClick: () => {
                  if (!isCurrentProject(mutationProjectId)) {
                    toast.error("Undo is no longer available after switching projects");
                    return;
                  }
                  void restoreDeletedFileReceipts(deletedFiles).then(({ restored, failed: restoreFailures }) => {
                    if (restored.length > 0) clearProjectPathCache(mutationProjectId);
                    if (!isCurrentProject(mutationProjectId)) return;
                    if (restored.length > 0) {
                      const restoredIds = new Set(restored.map((file) => file.id));
                      setFiles((current) => [...restored, ...current.filter((file) => !restoredIds.has(file.id))]);
                      onFilesChanged?.();
                    }
                    if (restoreFailures > 0) {
                      toast.error(
                        `Restored ${restored.length} file${restored.length === 1 ? "" : "s"}; ${restoreFailures} failed`,
                      );
                    } else {
                      toast.success(`Restored ${restored.length} file${restored.length === 1 ? "" : "s"}`);
                    }
                  });
                },
              }
            : undefined;
        const description =
          folderIdsToDelete.length > 0
            ? "Deleted files are recoverable. Deleted folders and their nested contents are not covered by Undo."
            : "Deleted files are recoverable.";
        if (failed > 0) {
          toast.error(`Deleted ${succeeded} item${succeeded === 1 ? "" : "s"}; couldn't delete ${failed}`, {
            description,
            action: undoAction,
          });
        } else {
          toast.success(`Deleted ${total} item${total === 1 ? "" : "s"}`, {
            description,
            action: undoAction,
          });
        }
      } finally {
        toast.dismiss(progressToast);
        bulkDeleteBusyRef.current = false;
        setDeleteFileBusy(false);
        endLocationMutation();
      }
    },
    [
      beginLocationMutation,
      canEdit,
      canvasItems,
      clearSelection,
      deleteFolder,
      deleteFileBusy,
      endLocationMutation,
      fetchFolders,
      isCurrentProject,
      onFilesChanged,
      onSelectedFileChange,
      openFile,
      projectId,
      setCanvasItems,
      setFiles,
      setOpenFile,
    ],
  );

  return { deleteFileBusy, handleConfirmDeleteFile, handleDeleteSelection, resetDeleteFileBusy };
}
