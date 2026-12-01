import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
// biome-ignore lint/style/noRestrictedImports: bun test does not resolve @/ for this page-level hook.
import type { ProjectFile } from "../api/files";
// biome-ignore lint/style/noRestrictedImports: bun test does not resolve @/ for this page-level hook.
import type { ProjectFolder } from "../api/folders";
// biome-ignore lint/style/noRestrictedImports: bun test does not resolve @/ for this page-level hook.
import type { WorkspaceTargetKind } from "../components/chat/AgentChatView";
// biome-ignore lint/style/noRestrictedImports: bun test does not resolve @/ for this page-level hook.
import type { FilesLocation } from "../components/project/generated-file-tree";
// biome-ignore lint/style/noRestrictedImports: bun test does not resolve @/ for this page-level hook.
import { filesLocationPath, resolveFilesLocation } from "../components/project/generated-file-tree";
// biome-ignore lint/style/noRestrictedImports: bun test does not resolve @/ for this page-level hook.
import type { AgentV2RouteMode, AgentV2RouteState } from "../lib/agent-v2-route-state";
// biome-ignore lint/style/noRestrictedImports: bun test does not resolve @/ for this page-level hook.
import { peekProjectPath, resolveProjectPath } from "../lib/project-path-resolver";
// biome-ignore lint/style/noRestrictedImports: bun test does not resolve @/ for this page-level hook.
import { useFilesNavStore } from "../stores/files-nav-store";
// biome-ignore lint/style/noRestrictedImports: bun test does not resolve @/ for this page-level hook.
import { useFoldersStore } from "../stores/folders-store";

const EMPTY_KNOWN_PATHS: ReadonlySet<string> = new Set();

interface UseChatFolderNavigationOptions {
  taskId: string;
  projectId: string | null;
  navigationIntentKey: string;
  files: readonly ProjectFile[];
  filesSettledProjectId: string | null;
  knownFilePaths?: ReadonlySet<string>;
  canLeaveVideoMode: () => Promise<boolean>;
  setMode: Dispatch<SetStateAction<AgentV2RouteMode>>;
  setSelectorPath: Dispatch<SetStateAction<string | null>>;
  /** The page's panel-boundary route writer, which owns the history rule. */
  updatePanelRouteState: (next: Partial<AgentV2RouteState>) => void;
  /** True while the Files view is the open panel; only then does the address carry the folder. */
  filesViewOpen?: boolean;
  /** The folder the address names (`?folder=`), or null. */
  routeFolderPath?: string | null;
  /** Restates the open folder in the address without a history entry. */
  replaceRouteFolderPath?: (path: string | null) => void;
}

interface ChatFolderNavigation {
  activeFilesLocation: FilesLocation | null;
  filesFolders: readonly ProjectFolder[] | undefined;
  navigateToRealFolder: (projectId: string, realFolderId: string | null) => void;
  navigateToVirtualPath: (projectId: string, realFolderId: string | null, virtualPath: readonly string[]) => void;
  workspaceTargetKind: (path: string) => WorkspaceTargetKind;
  /** Opens a chat link's folder, or the folder holding its file with that file selected, in Files. */
  handleChatFilesTargetClick: (path: string) => void;
  cancelPendingFolderOpen: () => void;
  resolvingPath: string | null;
}

export function buildChatFolderNavigationIntentKey(routeMode: AgentV2RouteMode, filePath: string | null): string {
  return JSON.stringify([routeMode, filePath]);
}

function filesLocationKey(location: FilesLocation | null): string {
  return JSON.stringify(
    location ? [location.projectId, location.realFolderId, location.virtualPath] : [null, null, []],
  );
}

/**
 * Owns Files projection reconciliation and durable chat-to-Files navigation,
 * including request identity so delayed hydration cannot override newer UI intent.
 * It is also the chat's one answer to "what does this path name in the project?",
 * read from the same catalog Files shows.
 */
export function useChatFolderNavigation({
  taskId,
  projectId,
  navigationIntentKey,
  files,
  filesSettledProjectId,
  knownFilePaths = EMPTY_KNOWN_PATHS,
  canLeaveVideoMode,
  setMode,
  setSelectorPath,
  updatePanelRouteState,
  filesViewOpen = false,
  routeFolderPath = null,
  replaceRouteFolderPath,
}: UseChatFolderNavigationOptions): ChatFolderNavigation {
  const requestIdRef = useRef(0);
  // The folder a link asked for, until Files shows it; the address is not rewritten meanwhile.
  const linkedFolderPathRef = useRef<string | null>(null);
  const lastRouteFolderPathRef = useRef<string | null | undefined>(undefined);
  const abortRef = useRef<AbortController | null>(null);
  const [resolvingPath, setResolvingPath] = useState<string | null>(null);
  const filesLocation = useFilesNavStore((state) => state.location);
  const bindFilesProject = useFilesNavStore((state) => state.bindProject);
  const navigateToRealFolderInStore = useFilesNavStore((state) => state.navigateToRealFolder);
  const navigateToVirtualPathInStore = useFilesNavStore((state) => state.navigateToVirtualPath);
  const focusFileInStore = useFilesNavStore((state) => state.focusFile);
  const locationMutationPending = useFilesNavStore((state) => state.locationMutationPending);
  const filesFolders = useFoldersStore((state) => (projectId ? state.byProject[projectId] : undefined));
  const filesFoldersLoading = useFoldersStore((state) =>
    projectId ? (state.loadingByProject[projectId] ?? false) : false,
  );
  const activeFilesLocation = useMemo(
    () =>
      projectId && filesLocation?.projectId === projectId
        ? filesLocation
        : projectId
          ? { projectId, realFolderId: null, virtualPath: [] }
          : null,
    [filesLocation, projectId],
  );
  const currentProjectFiles = useMemo(
    () => (projectId ? files.filter((file) => file.projectId === projectId) : []),
    [files, projectId],
  );
  const knownFolderPaths = useMemo(() => {
    const folders = new Set<string>();
    for (const path of knownFilePaths) {
      const segments = path.split("/");
      for (let length = 1; length < segments.length; length += 1) folders.add(segments.slice(0, length).join("/"));
    }
    return folders;
  }, [knownFilePaths]);

  const cancelPendingFolderOpen = useCallback(() => {
    requestIdRef.current += 1;
    linkedFolderPathRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    setResolvingPath(null);
  }, []);
  const navigateToRealFolder = useCallback(
    (nextProjectId: string, realFolderId: string | null) => {
      cancelPendingFolderOpen();
      navigateToRealFolderInStore(nextProjectId, realFolderId);
    },
    [cancelPendingFolderOpen, navigateToRealFolderInStore],
  );
  const navigateToVirtualPath = useCallback(
    (nextProjectId: string, realFolderId: string | null, virtualPath: readonly string[]) => {
      cancelPendingFolderOpen();
      navigateToVirtualPathInStore(nextProjectId, realFolderId, virtualPath);
    },
    [cancelPendingFolderOpen, navigateToVirtualPathInStore],
  );

  const workspaceTargetKind = useCallback(
    (path: string): WorkspaceTargetKind => {
      if (!projectId) return "unknown";
      if (knownFolderPaths.has(path)) return "folder";
      return peekProjectPath(projectId, path)?.kind ?? "pending";
    },
    [knownFolderPaths, projectId],
  );

  const handleChatFilesTargetClick = useCallback(
    (path: string) => {
      if (!projectId) return;
      const requestId = requestIdRef.current + 1;
      requestIdRef.current = requestId;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const originLocationKey = filesLocationKey(useFilesNavStore.getState().location);
      setResolvingPath(path);
      const superseded = () => {
        if (requestId !== requestIdRef.current) return true;
        if (originLocationKey === filesLocationKey(useFilesNavStore.getState().location)) return false;
        // The person moved Files meanwhile: their folder wins, so the address follows it again.
        linkedFolderPathRef.current = null;
        return true;
      };
      void (async () => {
        try {
          const target = await resolveProjectPath(projectId, path, { signal: controller.signal });
          if (superseded()) return;
          if (target.kind === "missing") {
            linkedFolderPathRef.current = null;
            toast.error("File not found");
            return;
          }
          if (!(await canLeaveVideoMode())) {
            linkedFolderPathRef.current = null;
            return;
          }
          if (superseded()) return;
          navigateToVirtualPathInStore(projectId, target.location.realFolderId, target.location.virtualPath);
          if (target.kind === "file") focusFileInStore(projectId, target.file.id);
          setMode("files");
          setSelectorPath(null);
          updatePanelRouteState({ mode: "files", filePath: null });
        } catch {
          if (controller.signal.aborted) return;
          linkedFolderPathRef.current = null;
          toast.error(`Couldn't open ${path}`);
        } finally {
          if (requestId === requestIdRef.current) {
            abortRef.current = null;
            setResolvingPath(null);
          }
        }
      })();
    },
    [
      canLeaveVideoMode,
      focusFileInStore,
      navigateToVirtualPathInStore,
      projectId,
      setMode,
      setSelectorPath,
      updatePanelRouteState,
    ],
  );

  useEffect(() => {
    if (projectId) bindFilesProject(projectId);
  }, [bindFilesProject, projectId]);

  useEffect(() => {
    if (
      !projectId ||
      !activeFilesLocation ||
      filesSettledProjectId !== projectId ||
      filesFolders === undefined ||
      filesFoldersLoading ||
      locationMutationPending > 0
    ) {
      return;
    }
    const resolved = resolveFilesLocation(activeFilesLocation, filesFolders, currentProjectFiles);
    if (
      resolved.realFolderId !== activeFilesLocation.realFolderId ||
      resolved.virtualPath.join("\0") !== activeFilesLocation.virtualPath.join("\0")
    ) {
      navigateToVirtualPathInStore(projectId, resolved.realFolderId, resolved.virtualPath);
    }
  }, [
    activeFilesLocation,
    currentProjectFiles,
    filesFolders,
    filesFoldersLoading,
    filesSettledProjectId,
    locationMutationPending,
    navigateToVirtualPathInStore,
    projectId,
  ]);

  // Navigation identity, task, and project are cancellation triggers, not values read in the body.
  // biome-ignore lint/correctness/useExhaustiveDependencies: identity changes cancel queued navigation
  useEffect(cancelPendingFolderOpen, [cancelPendingFolderOpen, navigationIntentKey, projectId, taskId]);

  // Address -> folder: only when `?folder=` itself changes (a link opened, Back pressed),
  // so the person's own navigation is never pulled back to the previous address.
  useEffect(() => {
    if (lastRouteFolderPathRef.current === routeFolderPath) return;
    lastRouteFolderPathRef.current = routeFolderPath;
    if (!routeFolderPath || !projectId) return;
    const current =
      activeFilesLocation && filesFolders !== undefined ? filesLocationPath(activeFilesLocation, filesFolders) : null;
    if (current === routeFolderPath) return;
    handleChatFilesTargetClick(routeFolderPath);
    linkedFolderPathRef.current = routeFolderPath;
  }, [activeFilesLocation, filesFolders, handleChatFilesTargetClick, projectId, routeFolderPath]);

  // Folder -> address: restate the open folder so a copied link reopens it.
  const catalogPending =
    filesSettledProjectId !== projectId ||
    filesFolders === undefined ||
    filesFoldersLoading ||
    locationMutationPending > 0;
  useEffect(() => {
    if (!filesViewOpen || !replaceRouteFolderPath || !activeFilesLocation) return;
    if (catalogPending || filesFolders === undefined || resolvingPath !== null) return;
    const path = filesLocationPath(activeFilesLocation, filesFolders);
    if (linkedFolderPathRef.current !== null) {
      if (path !== linkedFolderPathRef.current) return;
      linkedFolderPathRef.current = null;
    }
    if (path === (routeFolderPath ?? "")) return;
    replaceRouteFolderPath(path || null);
  }, [
    activeFilesLocation,
    catalogPending,
    filesFolders,
    filesViewOpen,
    replaceRouteFolderPath,
    resolvingPath,
    routeFolderPath,
  ]);

  return {
    activeFilesLocation,
    filesFolders,
    navigateToRealFolder,
    navigateToVirtualPath,
    workspaceTargetKind,
    handleChatFilesTargetClick,
    cancelPendingFolderOpen,
    resolvingPath,
  };
}
