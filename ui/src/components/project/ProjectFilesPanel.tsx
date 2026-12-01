import { type ReactElement, useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { ProjectFile } from "../../api/files";
import { useFocusedFileRequest } from "../../hooks/use-focused-file-request";
import type { UseProjectWorkspaceResult } from "../../hooks/useProjectWorkspace";
import { AGENT_V2_SESSION_PARAM, buildAgentV2RouteSearchParams } from "../../lib/agent-v2-route-state";
import { ProjectListView } from "./ProjectListView";
import { orderProjectFilesForList } from "./project-files-panel-data";

/**
 * The project Files browser shared by `ProjectCanvasPage` (`/projects/:id`) and
 * `AgentV2Page` (`/tasks/:id`). Both surfaces read the same project-scoped
 * `useProjectWorkspace`, so the Files tab shows identical contents on each —
 * restoring the single Files tab that the 19.05 page split (d48f318e) dropped
 * from the chat view. Extracted from a hot file (§14), it owns the file-row
 * ordering and open-routing logic in one place.
 */
export function ProjectFilesPanel({
  projectId,
  workspace,
  canEdit,
  workspaceModelEnabled = false,
  onEditWithAINavigate,
  onNavigationIntent,
  onOpenTimeline,
}: {
  projectId: string;
  workspace: UseProjectWorkspaceResult;
  canEdit: boolean;
  /** True for projects created directly with the shared workspace model. */
  workspaceModelEnabled?: boolean;
  /** "Edit with AI" handoff — passed by the standalone Files page (no live
   *  composer) to create a chat + navigate. Omitted in the agent split-view. */
  onEditWithAINavigate?: (projectId: string) => void;
  /** Cancels older deferred navigation before a local Files interaction wins. */
  onNavigationIntent?: () => void;
  onOpenTimeline?: () => void;
}): ReactElement {
  const navigate = useNavigate();
  const [selectedFile, setSelectedFile] = useState<ProjectFile | null>(null);

  const filesForList = useMemo(() => orderProjectFilesForList(workspace.files), [workspace.files]);
  useEffect(() => {
    if (
      selectedFile &&
      workspace.filesSettledProjectId === projectId &&
      !workspace.filesLoading &&
      !workspace.filesError &&
      !workspace.files.some((file) => file.id === selectedFile.id)
    ) {
      setSelectedFile(null);
    }
  }, [
    projectId,
    selectedFile,
    workspace.files,
    workspace.filesError,
    workspace.filesLoading,
    workspace.filesSettledProjectId,
  ]);

  useFocusedFileRequest(
    projectId,
    "list",
    workspace.files,
    workspace.filesSettledProjectId === projectId && !workspace.filesLoading,
    setSelectedFile,
  );

  const handleOpenFile = useCallback(
    (file: ProjectFile) => {
      onNavigationIntent?.();
      setSelectedFile(file);
    },
    [onNavigationIntent],
  );

  const handleOpenFullPreview = useCallback(
    (taskId: string, sessionId: string, filePath: string) => {
      const params = buildAgentV2RouteSearchParams(new URLSearchParams(), {
        mode: "preview",
        filePath,
      });
      params.set(AGENT_V2_SESSION_PARAM, sessionId);
      navigate(`/tasks/${encodeURIComponent(taskId)}?${params.toString()}`);
    },
    [navigate],
  );

  const handleSelectTask = useCallback((taskId: string) => navigate(`/tasks/${taskId}`), [navigate]);

  return (
    <div className="relative h-full">
      {workspaceModelEnabled && (
        <div className="absolute right-3 top-3 z-10 flex items-center gap-2">
          <span className="text-xs text-muted-foreground">Edit files in chat</span>
          <span className="rounded-full bg-primary px-2 py-0.5 text-xs font-medium text-primary-foreground">
            Workspace-native
          </span>
        </div>
      )}
      <ProjectListView
        projectId={projectId}
        files={filesForList}
        folders={workspace.folders}
        pendingGenerations={[]}
        selectedFile={selectedFile}
        selectedFileGeneration={null}
        canEdit={canEdit && !workspaceModelEnabled && workspace.catalogReady}
        // Deleting survives shared workspace mode: it writes no path, so it
        // cannot drift from the workspace the way a rename or move does.
        canDelete={canEdit && workspace.catalogReady}
        catalogReady={workspace.catalogReady}
        catalogError={workspace.filesError ?? workspace.foldersError}
        onRetryCatalog={() => void workspace.refreshCatalog()}
        onAddFile={workspace.handleAddFile}
        onAddFolder={workspace.handleAddFolder}
        onOpenFile={handleOpenFile}
        {...(onNavigationIntent ? { onNavigationIntent } : {})}
        onOpenFullPreview={handleOpenFullPreview}
        {...(onOpenTimeline ? { onOpenTimeline } : {})}
        {...(onEditWithAINavigate ? { onEditWithAINavigate } : {})}
        onOpenTask={handleSelectTask}
        onMoveFile={workspace.handleReparentFile}
        onCopyFile={workspace.handleCopyFile}
        onRenameFile={workspace.handleRenameFile}
        onDeleteFile={workspace.handleDeleteFile}
        onClosePreview={() => setSelectedFile(null)}
        onRenameFolder={workspace.handleRenameFolder}
        onDuplicateFolder={workspace.handleDuplicateFolder}
        onMoveFolder={workspace.handleMoveFolder}
        onDeleteFolder={workspace.handleDeleteFolder}
        designMdBusy={workspace.designMdBusy}
        onCreateDesignMdFromScratch={workspace.handleCreateDesignMdFromScratch}
        pendingEditFolderId={workspace.pendingEditFolderId}
        onPendingEditFolderConsumed={workspace.consumePendingEditFolder}
        onUploadFiles={workspace.handleUploadFiles}
      />
      {/* Hidden file input that handleAddFile triggers via fileInputRef. */}
      <input
        ref={workspace.fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => void workspace.handleFilesSelected(e)}
      />
    </div>
  );
}
