import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentSessionStatus } from "@/api/agent-session";
import { useAgentV2ProjectEvents, useSettledChatRowRefresh } from "@/hooks/use-agent-v2-project-events";
import { useProjectFileReconciliation } from "@/hooks/use-project-file-reconciliation";
import { useSessionFiles } from "@/hooks/use-session-files";
import type { ProjectFileReadyEvent } from "@/hooks/useProjectEvents";
import type { UseProjectWorkspaceResult } from "@/hooks/useProjectWorkspace";
import { useProjectWorkspace } from "@/hooks/useProjectWorkspace";
import type { AgentV2RouteMode, AgentV2RouteState } from "@/lib/agent-v2-route-state";
import { useTaskConversationStore } from "@/stores/task-conversation-store";
import { buildChatFolderNavigationIntentKey, useChatFolderNavigation } from "./use-chat-folder-navigation";

interface UseAgentV2WorkspaceOptions {
  projectId: string | null;
  canEdit: boolean;
  taskId: string;
  sessionId: string | null;
  fetchComments: (taskId: string) => Promise<unknown>;
  signalProjectFileReady: (ready: ProjectFileReadyEvent) => void;
  latestFileWriteSeq: number;
  runSettledSeq: number;
  editPersistSeq: number;
  status: AgentSessionStatus | null;
  routeMode: AgentV2RouteMode;
  activityOpen: boolean;
  routeFilePath: string | null;
  canLeaveVideoMode: () => Promise<boolean>;
  setMode: Dispatch<SetStateAction<AgentV2RouteMode>>;
  setSelectorPath: Dispatch<SetStateAction<string | null>>;
  updatePanelRouteState: (next: Partial<AgentV2RouteState>) => void;
  filesViewOpen: boolean;
  routeFolderPath: string | null;
  replaceRouteFolderPath: (path: string | null) => void;
}

export interface UseAgentV2WorkspaceResult {
  workspace: UseProjectWorkspaceResult;
  fileMutationsReady: boolean;
  projectFilesRefreshVersion: number;
  requestProjectDetails: () => void;
  reconcileProjectFiles: () => void;
  activeFilesLocation: ReturnType<typeof useChatFolderNavigation>["activeFilesLocation"];
  filesFolders: ReturnType<typeof useChatFolderNavigation>["filesFolders"];
  navigateToRealFolder: ReturnType<typeof useChatFolderNavigation>["navigateToRealFolder"];
  navigateToVirtualPath: ReturnType<typeof useChatFolderNavigation>["navigateToVirtualPath"];
  workspaceTargetKind: ReturnType<typeof useChatFolderNavigation>["workspaceTargetKind"];
  handleChatFilesTargetClick: ReturnType<typeof useChatFolderNavigation>["handleChatFilesTargetClick"];
  cancelPendingFolderOpen: ReturnType<typeof useChatFolderNavigation>["cancelPendingFolderOpen"];
  resolvingPath: ReturnType<typeof useChatFolderNavigation>["resolvingPath"];
}

interface AgentV2WorkspaceLoads {
  projectId: string | null;
  catalog: boolean;
  details: boolean;
}

export function latchAgentV2WorkspaceLoads(
  current: AgentV2WorkspaceLoads,
  projectId: string | null,
  requestCatalog: boolean,
  requestDetails: boolean,
): AgentV2WorkspaceLoads {
  const sameProject = current.projectId === projectId;
  return {
    projectId,
    catalog: (sameProject && current.catalog) || requestCatalog,
    details: (sameProject && current.details) || requestDetails,
  };
}

export function useAgentV2Workspace({
  projectId,
  canEdit,
  taskId,
  sessionId,
  fetchComments,
  signalProjectFileReady,
  latestFileWriteSeq,
  runSettledSeq,
  editPersistSeq,
  status,
  routeMode,
  activityOpen,
  routeFilePath,
  canLeaveVideoMode,
  setMode,
  setSelectorPath,
  updatePanelRouteState,
  filesViewOpen,
  routeFolderPath,
  replaceRouteFolderPath,
}: UseAgentV2WorkspaceOptions): UseAgentV2WorkspaceResult {
  const [loads, setLoads] = useState({ projectId, catalog: routeMode === "files", details: activityOpen });
  const requestedLoads = latchAgentV2WorkspaceLoads(loads, projectId, routeMode === "files", activityOpen);
  const loadCatalog = requestedLoads.catalog;
  const loadDetails = requestedLoads.details;
  useEffect(() => {
    setLoads((current) => {
      const next = latchAgentV2WorkspaceLoads(current, projectId, routeMode === "files", activityOpen);
      return current.projectId === next.projectId &&
        current.catalog === next.catalog &&
        current.details === next.details
        ? current
        : next;
    });
  }, [activityOpen, projectId, routeMode]);
  const requestProjectDetails = useCallback(() => {
    setLoads((current) => latchAgentV2WorkspaceLoads(current, projectId, routeMode === "files", true));
  }, [projectId, routeMode]);
  const workspace = useProjectWorkspace(projectId, canEdit, { loadCatalog, loadDetails });
  const chatFiles = useSessionFiles();
  const timelineItems = useTaskConversationStore((state) => state.tasks[taskId]?.items);
  const knownFilePaths = useMemo(() => {
    const paths = new Set(chatFiles.keys());
    for (const item of timelineItems ?? []) {
      if (item.type === "file" && !item.deletedAt) paths.add(item.path);
    }
    return paths;
  }, [chatFiles, timelineItems]);
  const fileMutationsReady = workspace.catalogReady;
  const latestProjectFileSignalSeq = Math.max(latestFileWriteSeq, runSettledSeq);
  const fileSignalKey = `${latestProjectFileSignalSeq}:${editPersistSeq}`;
  const [fileSignalRefreshVersion, setFileSignalRefreshVersion] = useState(0);
  const didMountFileSignalEffect = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: fileSignalKey is a refetch trigger, not read in the body
  useEffect(() => {
    if (!didMountFileSignalEffect.current) {
      didMountFileSignalEffect.current = true;
      return;
    }
    setFileSignalRefreshVersion((version) => version + 1);
  }, [fileSignalKey]);
  const { refreshVersion: projectFilesRefreshVersion, reconcileNow: reconcileProjectFiles } =
    useProjectFileReconciliation({
      enabled: Boolean(projectId) && loadCatalog,
      signalKey: fileSignalKey,
      status,
      refreshFiles: workspace.refreshFiles,
      onRefreshSettled: () => {
        if (!import.meta.env.DEV || performance.getEntriesByName("project-file-ready-reconcile-start").length === 0)
          return;
        performance.mark("project-file-ready-reconcile-end");
        const measure = performance.measure(
          "project-file-ready-reconcile",
          "project-file-ready-reconcile-start",
          "project-file-ready-reconcile-end",
        );
        console.debug("[project-files] ready event reconciled", { duration_ms: measure.duration });
        performance.clearMarks("project-file-ready-reconcile-start");
        performance.clearMarks("project-file-ready-reconcile-end");
        performance.clearMeasures("project-file-ready-reconcile");
      },
    });
  const folderNavigation = useChatFolderNavigation({
    taskId,
    projectId,
    navigationIntentKey: buildChatFolderNavigationIntentKey(routeMode, routeFilePath),
    files: workspace.files,
    filesSettledProjectId: workspace.filesSettledProjectId,
    knownFilePaths,
    canLeaveVideoMode,
    setMode,
    setSelectorPath,
    updatePanelRouteState,
    filesViewOpen,
    routeFolderPath,
    replaceRouteFolderPath,
  });

  useAgentV2ProjectEvents({
    projectId,
    taskId,
    sessionId,
    fetchComments,
    catalogLoaded: loadCatalog,
    reconcileProjectFiles: () => {
      if (import.meta.env.DEV) performance.mark("project-file-ready-reconcile-start");
      reconcileProjectFiles();
    },
    onProjectFileReady: (ready) => {
      setFileSignalRefreshVersion((version) => version + 1);
      signalProjectFileReady(ready);
    },
  });
  useSettledChatRowRefresh(projectId, taskId, status);

  return {
    workspace,
    fileMutationsReady,
    projectFilesRefreshVersion: projectFilesRefreshVersion + fileSignalRefreshVersion,
    requestProjectDetails,
    reconcileProjectFiles,
    ...folderNavigation,
  };
}
