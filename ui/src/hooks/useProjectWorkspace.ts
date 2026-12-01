/**
 * Encapsulates the data + handlers a project workspace screen needs to feed
 * `ProjectListView` and `ProjectSharePanel`: files, folders, activity,
 * team members, plus the CRUD callbacks that mutate them. Lifted out of the
 * legacy `ProjectPage` so the slimmer `ProjectCanvasPage` can reuse the same
 * behaviour without re-implementing optimistic state, toasts, and refetches.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { putProjectDesignMd } from "@/api/design-md";
import { deleteFile as deleteProjectFile, listAllFiles, type ProjectFile, restoreFile, updateFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import {
  addProjectCollaborator,
  deleteProjectCollaborator,
  getProject,
  type ProjectActivityEntry,
  type ProjectCollaborator,
  updateProject,
  updateProjectCollaborator,
} from "@/api/projects";
import { getTeamMembers, type TeamMember } from "@/api/teams";
import { copyWithToast } from "@/components/shared/copy-toast";
import { duplicateFolderInPlace } from "@/lib/duplicate-folder";
import { keepIfEqual } from "@/lib/keep-if-equal";
import { nextFolderName } from "@/lib/next-folder-name";
import { describeProjectFilesError } from "@/lib/project-files-errors";
import { clearProjectPathCache } from "@/lib/project-path-resolver";
import { copyFileToFolder } from "@/lib/upload-file";
import { useFilesNavStore } from "@/stores/files-nav-store";
import { useFoldersStore } from "@/stores/folders-store";
import { useProjectStore } from "@/stores/project-store";
import { restoreProjectFileIfCurrent } from "./project-file-undo-guard";
import { loadProjectFilesProgressively } from "./project-files-progressive-loader";
import { type FileUploadManager, useFileUpload } from "./use-file-upload";
import { mergeOpenFolderFiles, useOpenFolderFiles } from "./use-open-folder-files";

const EMPTY_FOLDERS: ProjectFolder[] = [];
const EMPTY_PROJECT_FILES: ProjectFile[] = [];
const EMPTY_ACTIVITY: ProjectActivityEntry[] = [];
const EMPTY_TEAM_MEMBERS: TeamMember[] = [];

const DEFAULT_DESIGN_MD = `# DESIGN.md\n\nDescribe the brand, tone, audience, and visual references here.\n`;

export interface UseProjectWorkspaceResult {
  files: ProjectFile[];
  folders: ProjectFolder[];
  filesLoading: boolean;
  filesSettledProjectId: string | null;
  filesError: string | null;
  foldersLoading: boolean;
  foldersSettled: boolean;
  foldersError: string | null;
  catalogReady: boolean;
  activity: ProjectActivityEntry[];
  teamMembers: TeamMember[];
  canEdit: boolean;
  shareUrl: string;
  collaborationBusy: boolean;
  collaborators: ProjectCollaborator[];

  refreshFiles: () => Promise<void>;
  refreshCatalog: () => Promise<void>;
  refreshDetails: () => Promise<void>;

  // File CRUD
  fileUploadManager: FileUploadManager;
  fileInputRef: React.MutableRefObject<HTMLInputElement | null>;
  handleAddFile: (parentFolderId: string | null) => void;
  handleFilesSelected: (e: React.ChangeEvent<HTMLInputElement>) => Promise<void>;
  handleUploadFiles: (files: File[], parentFolderId: string | null) => Promise<void>;
  handleRenameFile: (fileId: string, name: string) => Promise<void>;
  handleDeleteFile: (fileId: string) => Promise<boolean>;
  handleReparentFile: (fileId: string, parentFolderId: string | null) => Promise<void>;
  handleCopyFile: (fileId: string, targetFolderId: string | null) => Promise<void>;

  // Folder CRUD
  pendingEditFolderId: string | null;
  consumePendingEditFolder: () => void;
  handleAddFolder: (parentFolderId: string | null) => Promise<void>;
  handleRenameFolder: (folderId: string, name: string) => Promise<void>;
  handleDuplicateFolder: (folderId: string) => Promise<void>;
  handleMoveFolder: (folderId: string, parentFolderId: string | null) => Promise<void>;
  handleDeleteFolder: (folderId: string) => Promise<boolean>;

  // design.md
  designMdBusy: boolean;
  handleCreateDesignMdFromScratch: () => Promise<void>;

  // Sharing
  handleCopyShareLink: () => void;
  handleChangeVisibility: (visibility: "private" | "team") => void;
  handleChangeDefaultAccess: (access: "view" | "edit") => void;
  handleAddCollaborator: (userId: string, role: "editor" | "viewer") => void;
  handleUpdateCollaborator: (userId: string, role: "editor" | "viewer") => void;
  handleDeleteCollaborator: (userId: string) => void;
}

interface UseProjectWorkspaceOptions {
  loadCatalog?: boolean;
  loadDetails?: boolean;
}

export function useProjectWorkspace(
  projectId: string | null,
  canEdit: boolean,
  { loadCatalog = true, loadDetails = true }: UseProjectWorkspaceOptions = {},
): UseProjectWorkspaceResult {
  const fetchProjects = useProjectStore((s) => s.fetchProjects);
  const beginLocationMutation = useFilesNavStore((s) => s.beginLocationMutation);
  const endLocationMutation = useFilesNavStore((s) => s.endLocationMutation);

  const projectFolders = useFoldersStore((s) => (projectId ? s.byProject[projectId] : undefined)) ?? EMPTY_FOLDERS;
  const foldersLoading = useFoldersStore((s) => (projectId ? (s.loadingByProject[projectId] ?? false) : false));
  const foldersError = useFoldersStore((s) => (projectId ? (s.errorByProject[projectId] ?? null) : null));
  const foldersSettled = useFoldersStore((s) => (projectId ? Object.hasOwn(s.byProject, projectId) : false));
  const fetchFolders = useFoldersStore((s) => s.fetchFolders);
  const createFolderInStore = useFoldersStore((s) => s.createFolder);
  const renameFolderInStore = useFoldersStore((s) => s.renameFolder);
  const moveFolderInStore = useFoldersStore((s) => s.moveFolder);
  const deleteFolderInStore = useFoldersStore((s) => s.deleteFolder);

  const [projectFiles, setProjectFiles] = useState<ProjectFile[]>([]);
  const [projectFilesProjectId, setProjectFilesProjectId] = useState<string | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesSettledProjectId, setFilesSettledProjectId] = useState<string | null>(null);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [activity, setActivity] = useState<ProjectActivityEntry[]>(EMPTY_ACTIVITY);
  const [teamMembers, setTeamMembers] = useState<TeamMember[]>(EMPTY_TEAM_MEMBERS);
  const [collaborators, setCollaborators] = useState<ProjectCollaborator[]>([]);
  const [collaborationBusy, setCollaborationBusy] = useState(false);
  const [designMdBusy, setDesignMdBusy] = useState(false);
  const [pendingEditFolderId, setPendingEditFolderId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pendingParentFolderIdRef = useRef<string | null>(null);
  const filesRequestEpochRef = useRef(0);
  const filesAbortControllerRef = useRef<AbortController | null>(null);
  const filesSettledProjectIdRef = useRef(filesSettledProjectId);
  filesSettledProjectIdRef.current = filesSettledProjectId;
  const currentProjectIdRef = useRef(projectId);
  currentProjectIdRef.current = projectId;
  const catalogFiles = projectFilesProjectId === projectId ? projectFiles : EMPTY_PROJECT_FILES;
  const filesLocation = useFilesNavStore((s) => s.location);
  const openFolderFiles = useOpenFolderFiles(
    projectId,
    filesLocation,
    filesSettledProjectId === projectId,
    loadCatalog,
  );
  const currentProjectFiles = useMemo(
    () => mergeOpenFolderFiles(catalogFiles, openFolderFiles),
    [catalogFiles, openFolderFiles],
  );
  const catalogReady =
    projectId !== null &&
    filesSettledProjectId === projectId &&
    !filesLoading &&
    filesError === null &&
    foldersSettled &&
    !foldersLoading &&
    foldersError === null;
  const catalogReadyRef = useRef(catalogReady);
  catalogReadyRef.current = catalogReady;
  const catalogErrorRef = useRef<string | null>(filesError ?? foldersError);
  catalogErrorRef.current = filesError ?? foldersError;

  const handleFileUploadDone = useCallback((uploaded: ProjectFile) => {
    toast.success(`Uploaded "${uploaded.name}"`);
  }, []);
  const handleFileUploadError = useCallback((err: unknown, file: File) => {
    toast.error(`Upload failed for ${file.name}: ${describeProjectFilesError(err)}`);
  }, []);
  const fileUploadManager = useFileUpload({
    projectId,
    onDone: handleFileUploadDone,
    onError: handleFileUploadError,
  });

  const refuseIfMutationUnavailable = useCallback((): boolean => {
    if (!canEdit) {
      toast.info("You only have view access on this project.");
      return true;
    }
    if (catalogReadyRef.current) return false;
    toast.info(
      catalogErrorRef.current
        ? "Files couldn't finish loading. Retry before editing."
        : "Files are still loading. Try again when loading finishes.",
    );
    return true;
  }, [canEdit]);

  const refreshFiles = useCallback(async () => {
    if (!projectId) return;
    const requestedProjectId = projectId;
    if (currentProjectIdRef.current !== requestedProjectId) return;
    filesAbortControllerRef.current?.abort();
    const controller = new AbortController();
    filesAbortControllerRef.current = controller;
    const requestEpoch = ++filesRequestEpochRef.current;
    const shouldRevealFirstPage = filesSettledProjectIdRef.current !== requestedProjectId;
    setFilesLoading(true);
    setFilesError(null);
    if (shouldRevealFirstPage) setFilesSettledProjectId(null);
    try {
      const list = await loadProjectFilesProgressively({
        projectId: requestedProjectId,
        revealFirstPage: shouldRevealFirstPage,
        loadAllFiles: listAllFiles,
        isCurrent: () =>
          !controller.signal.aborted &&
          requestEpoch === filesRequestEpochRef.current &&
          currentProjectIdRef.current === requestedProjectId,
        publishFirstPage: (partialFiles) => {
          setProjectFiles(partialFiles);
          setProjectFilesProjectId(requestedProjectId);
        },
        signal: controller.signal,
      });
      if (list === null) return;
      // A tab coming back on screen refetches; an unchanged list keeps its identity
      // so the chat's file links and every row that reads them do not re-render.
      setProjectFiles((previous) => keepIfEqual(previous, list));
      setProjectFilesProjectId(requestedProjectId);
      filesSettledProjectIdRef.current = requestedProjectId;
      setFilesSettledProjectId(requestedProjectId);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (requestEpoch !== filesRequestEpochRef.current || currentProjectIdRef.current !== requestedProjectId) return;
      const msg = err instanceof Error ? err.message : "unknown";
      catalogErrorRef.current = msg;
      setFilesError(msg);
      toast.error(`Couldn't load files: ${msg}`);
    } finally {
      if (requestEpoch === filesRequestEpochRef.current && currentProjectIdRef.current === requestedProjectId) {
        setFilesLoading(false);
        const foldersState = useFoldersStore.getState();
        catalogReadyRef.current =
          filesSettledProjectIdRef.current === requestedProjectId &&
          catalogErrorRef.current === null &&
          Object.hasOwn(foldersState.byProject, requestedProjectId) &&
          !(foldersState.loadingByProject[requestedProjectId] ?? false) &&
          (foldersState.errorByProject[requestedProjectId] ?? null) === null;
        if (filesAbortControllerRef.current === controller) filesAbortControllerRef.current = null;
      }
    }
  }, [projectId]);

  const refreshDetails = useCallback(async () => {
    if (!projectId) return;
    try {
      const [detail, members] = await Promise.all([getProject(projectId), getTeamMembers()]);
      setActivity((previous) => keepIfEqual(previous, detail.activity));
      setCollaborators((previous) => keepIfEqual(previous, detail.project.collaborators));
      setTeamMembers((previous) => keepIfEqual(previous, members.members));
    } catch (err) {
      toast.error(`Couldn't load project details: ${err instanceof Error ? err.message : "unknown"}`);
    }
  }, [projectId]);

  const refreshCatalog = useCallback(async () => {
    if (!projectId) return;
    await Promise.all([refreshFiles(), fetchFolders(projectId)]);
  }, [fetchFolders, projectId, refreshFiles]);

  useEffect(() => {
    if (!projectId || !loadCatalog) return;
    void refreshCatalog();
  }, [loadCatalog, projectId, refreshCatalog]);

  useEffect(() => {
    if (!projectId || !loadDetails) return;
    void refreshDetails();
  }, [loadDetails, projectId, refreshDetails]);

  useEffect(() => () => filesAbortControllerRef.current?.abort(), []);

  // File handlers --------------------------------------------------------

  const handleUploadFiles = useCallback(
    async (chosen: File[], parentFolderId: string | null) => {
      if (!projectId || chosen.length === 0) return;
      if (refuseIfMutationUnavailable()) return;
      let uploadedAny = false;
      for (const file of chosen) {
        const uploaded = await fileUploadManager.startUpload(file, { parentFolderId });
        uploadedAny ||= uploaded !== null;
      }
      if (uploadedAny) {
        clearProjectPathCache(projectId);
        await refreshFiles();
      }
    },
    [fileUploadManager.startUpload, projectId, refreshFiles, refuseIfMutationUnavailable],
  );

  const handleAddFile = useCallback(
    (parentFolderId: string | null) => {
      if (refuseIfMutationUnavailable()) return;
      pendingParentFolderIdRef.current = parentFolderId;
      fileInputRef.current?.click();
    },
    [refuseIfMutationUnavailable],
  );

  const handleFilesSelected = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const chosen = Array.from(e.target.files ?? []);
      const parentFolderId = pendingParentFolderIdRef.current;
      e.target.value = "";
      pendingParentFolderIdRef.current = null;
      await handleUploadFiles(chosen, parentFolderId);
    },
    [handleUploadFiles],
  );

  const handleRenameFile = useCallback(
    async (fileId: string, name: string) => {
      if (refuseIfMutationUnavailable()) return;
      const trimmed = name.trim();
      if (!trimmed) return;
      const prev = currentProjectFiles.find((f) => f.id === fileId) ?? null;
      setProjectFiles((state) => state.map((f) => (f.id === fileId ? { ...f, name: trimmed } : f)));
      try {
        const updated = await updateFile(fileId, { name: trimmed });
        setProjectFiles((state) => state.map((f) => (f.id === fileId ? updated : f)));
        if (projectId) clearProjectPathCache(projectId);
        toast.success(`Renamed "${updated.name}"`);
      } catch (err) {
        if (prev) setProjectFiles((state) => state.map((f) => (f.id === fileId ? prev : f)));
        toast.error(`Couldn't rename file: ${describeProjectFilesError(err)}`);
      }
    },
    [currentProjectFiles, projectId, refuseIfMutationUnavailable],
  );

  const handleDeleteFile = useCallback(
    async (fileId: string) => {
      if (refuseIfMutationUnavailable()) return false;
      const deleted = currentProjectFiles.find((f) => f.id === fileId) ?? null;
      beginLocationMutation();
      setProjectFiles((state) => state.filter((f) => f.id !== fileId));
      try {
        const receipt = await deleteProjectFile(fileId);
        if (projectId) clearProjectPathCache(projectId);
        toast.success(deleted ? `Deleted "${deleted.name}"` : "File deleted", {
          description: "The file is recoverable.",
          action: deleted
            ? {
                label: "Undo",
                onClick: () => {
                  void restoreProjectFileIfCurrent({
                    currentProjectId: () => currentProjectIdRef.current,
                    receiptProjectId: projectId,
                    restore: () => restoreFile(fileId, receipt.deletedAt),
                  })
                    .then((restored) => {
                      if (!restored) return;
                      if (projectId) clearProjectPathCache(projectId);
                      if (currentProjectIdRef.current !== projectId) return;
                      setProjectFiles((state) => [restored, ...state.filter((file) => file.id !== restored.id)]);
                      toast.success(`Restored "${restored.name}"`);
                    })
                    .catch((error) => {
                      toast.error(`Couldn't restore file: ${describeProjectFilesError(error)}`);
                    });
                },
              }
            : undefined,
        });
        return true;
      } catch (err) {
        if (deleted && currentProjectIdRef.current === projectId) {
          setProjectFiles((state) => [deleted, ...state.filter((file) => file.id !== deleted.id)]);
        }
        toast.error(`Couldn't delete file: ${describeProjectFilesError(err)}`);
        return false;
      } finally {
        endLocationMutation();
      }
    },
    [beginLocationMutation, currentProjectFiles, endLocationMutation, projectId, refuseIfMutationUnavailable],
  );

  const handleReparentFile = useCallback(
    async (fileId: string, nextFolderId: string | null) => {
      if (refuseIfMutationUnavailable()) return;
      let prev: ProjectFile | null = null;
      beginLocationMutation();
      setProjectFiles((state) => {
        prev = state.find((f) => f.id === fileId) ?? null;
        return state.map((f) => (f.id === fileId ? { ...f, parentFolderId: nextFolderId } : f));
      });
      try {
        const updated = await updateFile(fileId, { parentFolderId: nextFolderId });
        setProjectFiles((state) => state.map((f) => (f.id === fileId ? updated : f)));
        if (projectId) clearProjectPathCache(projectId);
      } catch (err) {
        if (prev) setProjectFiles((state) => state.map((f) => (f.id === fileId ? (prev as ProjectFile) : f)));
        toast.error(`Couldn't move file: ${describeProjectFilesError(err)}`);
      } finally {
        endLocationMutation();
      }
    },
    [beginLocationMutation, endLocationMutation, projectId, refuseIfMutationUnavailable],
  );

  const handleCopyFile = useCallback(
    async (fileId: string, targetFolderId: string | null) => {
      if (!projectId || refuseIfMutationUnavailable()) return;
      const source = currentProjectFiles.find((f) => f.id === fileId) ?? null;
      if (!source) return;
      try {
        await copyFileToFolder(projectId, source, targetFolderId);
        clearProjectPathCache(projectId);
        toast.success(`Copied "${source.name}"`);
        void refreshFiles();
      } catch (err) {
        toast.error(`Couldn't copy file: ${describeProjectFilesError(err)}`);
      }
    },
    [currentProjectFiles, projectId, refreshFiles, refuseIfMutationUnavailable],
  );

  // Folder handlers ------------------------------------------------------

  const consumePendingEditFolder = useCallback(() => setPendingEditFolderId(null), []);

  const handleAddFolder = useCallback(
    async (parentFolderId: string | null) => {
      if (!projectId || refuseIfMutationUnavailable()) return;
      try {
        const sameParent = projectFolders.filter((f) => (f.parentFolderId ?? null) === (parentFolderId ?? null));
        const folder = await createFolderInStore(projectId, {
          name: nextFolderName(sameParent.map((f) => f.name)),
          ...(parentFolderId ? { parentFolderId } : {}),
        });
        setPendingEditFolderId(folder.id);
      } catch (err) {
        toast.error(`Couldn't create folder: ${describeProjectFilesError(err)}`);
      }
    },
    [createFolderInStore, projectFolders, projectId, refuseIfMutationUnavailable],
  );

  const handleRenameFolder = useCallback(
    async (folderId: string, name: string) => {
      if (!projectId || refuseIfMutationUnavailable()) return;
      try {
        await renameFolderInStore(projectId, folderId, name);
      } catch (err) {
        toast.error(`Couldn't rename folder: ${describeProjectFilesError(err)}`);
      }
    },
    [projectId, refuseIfMutationUnavailable, renameFolderInStore],
  );

  const handleDuplicateFolder = useCallback(
    async (folderId: string) => {
      if (!projectId || refuseIfMutationUnavailable()) return;
      try {
        const copy = await duplicateFolderInPlace(folderId, {
          projectId,
          folders: projectFolders,
          files: currentProjectFiles,
          createFolder: createFolderInStore,
          deleteFolder: deleteFolderInStore,
        });
        await Promise.all([refreshFiles(), fetchFolders(projectId)]);
        toast.success(`Duplicated "${copy.name}"`);
      } catch (err) {
        toast.error(`Couldn't duplicate folder: ${describeProjectFilesError(err)}`);
      }
    },
    [
      createFolderInStore,
      currentProjectFiles,
      deleteFolderInStore,
      fetchFolders,
      projectFolders,
      projectId,
      refreshFiles,
      refuseIfMutationUnavailable,
    ],
  );

  const handleMoveFolder = useCallback(
    async (folderId: string, parentFolderId: string | null) => {
      if (!projectId || refuseIfMutationUnavailable()) return;
      beginLocationMutation();
      try {
        await moveFolderInStore(projectId, folderId, parentFolderId);
      } catch (err) {
        toast.error(`Couldn't move folder: ${describeProjectFilesError(err)}`);
      } finally {
        endLocationMutation();
      }
    },
    [beginLocationMutation, endLocationMutation, moveFolderInStore, projectId, refuseIfMutationUnavailable],
  );

  const handleDeleteFolder = useCallback(
    async (folderId: string): Promise<boolean> => {
      if (!projectId || refuseIfMutationUnavailable()) return false;
      beginLocationMutation();
      try {
        await deleteFolderInStore(projectId, folderId);
        await refreshFiles();
        return true;
      } catch (err) {
        toast.error(`Couldn't delete folder: ${describeProjectFilesError(err)}`);
        return false;
      } finally {
        endLocationMutation();
      }
    },
    [
      beginLocationMutation,
      deleteFolderInStore,
      endLocationMutation,
      projectId,
      refreshFiles,
      refuseIfMutationUnavailable,
    ],
  );

  // design.md ------------------------------------------------------------

  const handleCreateDesignMdFromScratch = useCallback(async () => {
    if (!projectId || designMdBusy || refuseIfMutationUnavailable()) return;
    setDesignMdBusy(true);
    try {
      await putProjectDesignMd(projectId, DEFAULT_DESIGN_MD, null);
      toast.success("DESIGN.md added to project");
      await refreshFiles();
    } catch (err) {
      toast.error(`Couldn't create DESIGN.md: ${describeProjectFilesError(err)}`);
    } finally {
      setDesignMdBusy(false);
    }
  }, [designMdBusy, projectId, refreshFiles, refuseIfMutationUnavailable]);

  // Sharing --------------------------------------------------------------

  const shareUrl = useMemo(() => (projectId ? `${window.location.origin}/projects/${projectId}` : ""), [projectId]);

  const runCollaborationMutation = useCallback(
    async (work: () => Promise<void>, successMessage: string) => {
      setCollaborationBusy(true);
      try {
        await work();
        await Promise.all([refreshDetails(), fetchProjects()]);
        toast.success(successMessage);
      } catch (err) {
        toast.error(`Couldn't update sharing: ${err instanceof Error ? err.message : "unknown"}`);
      } finally {
        setCollaborationBusy(false);
      }
    },
    [fetchProjects, refreshDetails],
  );

  const handleCopyShareLink = useCallback(() => {
    if (!shareUrl) return;
    void copyWithToast(shareUrl, "Project link copied");
  }, [shareUrl]);

  const handleChangeVisibility = useCallback(
    (visibility: "private" | "team") => {
      if (!projectId) return;
      void runCollaborationMutation(
        () => updateProject(projectId, { visibility }).then(() => undefined),
        visibility === "private" ? "Project is now private" : "Team share enabled",
      );
    },
    [projectId, runCollaborationMutation],
  );

  const handleChangeDefaultAccess = useCallback(
    (defaultAccess: "view" | "edit") => {
      if (!projectId) return;
      void runCollaborationMutation(
        () => updateProject(projectId, { defaultAccess }).then(() => undefined),
        defaultAccess === "edit" ? "Team members can now edit" : "Team members can now view",
      );
    },
    [projectId, runCollaborationMutation],
  );

  const handleAddCollaborator = useCallback(
    (userId: string, role: "editor" | "viewer") => {
      if (!projectId) return;
      void runCollaborationMutation(async () => {
        await addProjectCollaborator(projectId, { userId, role });
      }, "Collaborator added");
    },
    [projectId, runCollaborationMutation],
  );

  const handleUpdateCollaborator = useCallback(
    (userId: string, role: "editor" | "viewer") => {
      if (!projectId) return;
      void runCollaborationMutation(async () => {
        await updateProjectCollaborator(projectId, userId, role);
      }, "Collaborator updated");
    },
    [projectId, runCollaborationMutation],
  );

  const handleDeleteCollaborator = useCallback(
    (userId: string) => {
      if (!projectId) return;
      void runCollaborationMutation(async () => {
        await deleteProjectCollaborator(projectId, userId);
      }, "Collaborator removed");
    },
    [projectId, runCollaborationMutation],
  );

  return {
    files: currentProjectFiles,
    folders: projectFolders,
    filesLoading,
    filesSettledProjectId,
    filesError,
    foldersLoading,
    foldersSettled,
    foldersError,
    catalogReady,
    activity,
    teamMembers,
    canEdit,
    shareUrl,
    collaborationBusy,
    collaborators,
    refreshFiles,
    refreshCatalog,
    refreshDetails,
    fileUploadManager,
    fileInputRef,
    handleAddFile,
    handleFilesSelected,
    handleUploadFiles,
    handleRenameFile,
    handleDeleteFile,
    handleReparentFile,
    handleCopyFile,
    pendingEditFolderId,
    consumePendingEditFolder,
    handleAddFolder,
    handleRenameFolder,
    handleDuplicateFolder,
    handleMoveFolder,
    handleDeleteFolder,
    designMdBusy,
    handleCreateDesignMdFromScratch,
    handleCopyShareLink,
    handleChangeVisibility,
    handleChangeDefaultAccess,
    handleAddCollaborator,
    handleUpdateCollaborator,
    handleDeleteCollaborator,
  };
}
