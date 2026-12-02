import {
  BookOpen,
  Clock,
  FolderClosed,
  Globe,
  LayoutList,
  Link as LinkIcon,
  Plus,
  Puzzle,
  Server,
  Settings,
} from "lucide-react";
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { toast } from "sonner";
import { createTask } from "@/api/tasks";
import { ProjectCapabilitiesMenu } from "@/components/agent-tools/ProjectCapabilitiesMenu";
import { browserTabsShown, openProjectBrowser } from "@/components/browser/browser-tabs";
import { ProjectCanvas } from "@/components/canvas/ProjectCanvas";
import { FilesStatusBar } from "@/components/files/FilesStatusBar";
import { FilesWorkspace } from "@/components/files/FilesWorkspace";
import { IncompleteFilesMirrorBanner } from "@/components/project/files-mirror-notices";
import { FloatingNewChatComposer } from "@/components/project/floating-new-chat-composer";
import { buildFilesBreadcrumbs, resolveFilesLocation } from "@/components/project/generated-file-tree";
import { ProjectActivityFeed } from "@/components/project/ProjectActivityFeed";
import { ProjectBreadcrumb } from "@/components/project/ProjectBreadcrumb";
import { ProjectChatsList } from "@/components/project/ProjectChatsList";
import { ProjectFilesPanel } from "@/components/project/ProjectFilesPanel";
import { ProjectHeaderActions } from "@/components/project/ProjectHeaderActions";
import { ProjectSharePanel } from "@/components/project/ProjectSharePanel";
import { MobileProjectChatsList } from "@/components/project/projects-mobile/MobileProjectChatsList";
import { MobileRenameChatSheet } from "@/components/project/recents-mobile/MobileRenameChatSheet";
import { useMobileChatRowActions } from "@/components/project/recents-mobile/use-mobile-chat-row-actions";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import { ChatComposerStyleScope } from "@/components/prompt/chat-composer-style-scope";
import {
  MOBILE_NAV_RESERVE_CLASS,
  mobileTabBarReserveClass,
} from "@/components/prompt/composer-mobile/use-mobile-composer-dock";
import { MobileActionDrawer } from "@/components/shell/nav-mobile/MobileActionDrawer";
import { MobileSurfaceHeader } from "@/components/shell/nav-mobile/MobileSurfaceHeader";
import { type MobileNavRowItem, MobileSurfaceNavRow } from "@/components/shell/nav-mobile/MobileSurfaceNavRow";
import { Button, Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle, Skeleton } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { useMobileEdgeSwipeBack } from "@/hooks/use-mobile-edge-swipe-back";
import { useProjectById } from "@/hooks/use-project-by-id";
import { useProjectChats } from "@/hooks/use-project-chats";
import { useProjectFilesLiveRefresh } from "@/hooks/use-project-files-live-refresh";
import { useProjectHasRuntimeServer } from "@/hooks/use-project-runtime-server";
import { useTabOwnedNavigate } from "@/hooks/use-tab-owned-navigate";
import { useProjectWorkspace } from "@/hooks/useProjectWorkspace";
import { buildAgentToolsPath } from "@/lib/agent-tools-routes";
import { AGENT_V2_SESSION_PARAM, buildAgentV2RouteSearchParams } from "@/lib/agent-v2-route-state";
import { rememberLastProject } from "@/lib/last-project";
import { lazyPage } from "@/lib/lazy-page";
import { newChatNavigation } from "@/lib/new-chat-destination";
import { modeForPathname, type ProjectViewMode } from "@/lib/project-view-mode";
import { TABLET_TOUCH_PANEL_CONTROLS } from "@/lib/tablet-touch";
import { ProjectSettingsContent } from "@/pages/ProjectSitesPage";
import { ProjectSkillsView } from "@/pages/project-skills-view";
import { useAuthStore } from "@/stores/auth-store";
import { useFilesNavStore } from "@/stores/files-nav-store";
import { useFilesViewStore } from "@/stores/files-view-store";
import { useFoldersStore } from "@/stores/folders-store";
import { useProjectComputerStarting } from "@/stores/project-computer-store";
import { useProjectStore } from "@/stores/project-store";
import { useTaskStore } from "@/stores/task-store";

const ServerRuntimePanel = lazyPage(() =>
  import("@/components/agent-runtime/ServerRuntimePanel").then((m) => ({ default: m.ServerRuntimePanel })),
);

/**
 * `/projects/:id` — Codex-style project workspace, consistent with the chat
 * page (AgentV2Page): shadcn breadcrumb with the current view, and a header of
 * New chat, Share and one More menu (`ProjectHeaderActions`) that holds the
 * views (Chats · Files · Settings · Skills), tools and project actions.
 *
 * Existing chats live in the left rail; the bottom prompt (canvas mode) starts
 * a new one. Files mode keeps full CRUD on files / folders / design.md. Settings
 * renders the project settings panel inline.
 */
export function ProjectCanvasPage(): ReactElement {
  const { id: projectId } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const beginTabOwnedNavigation = useTabOwnedNavigate();
  const location = useLocation();
  const mode = modeForPathname(location.pathname);
  const project = useProjectById(projectId ?? null);
  const fetchProjects = useProjectStore((s) => s.fetchProjects);
  const setActiveProjectId = useProjectStore((s) => s.setActiveProjectId);
  const updateProject = useProjectStore((s) => s.updateProject);
  const authUser = useAuthStore((s) => s.user);

  const fetchProjectTasks = useTaskStore((s) => s.fetchProjectTasks);
  const tasksLoading = useTaskStore((s) => s.loading);

  const { tasks: projectTasks, settled: projectChatsSettled } = useProjectChats(projectId ?? null);
  const [tasksSettled, setTasksSettled] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [sharingOpen, setSharingOpen] = useState(false);
  // The menu's Rename asks the breadcrumb's name to start editing; each bump is one request.
  const [renameRequest, setRenameRequest] = useState(0);

  const canEdit = project?.currentUserCanEdit ?? false;
  const canRenameProject = canEdit && project?.kind !== "inbox";
  const workspace = useProjectWorkspace(projectId ?? null, canEdit);
  const fileMutationsReady = workspace.catalogReady;
  const filesView = useFilesViewStore((s) => s.view);
  const setFilesView = useFilesViewStore((s) => s.setView);
  const filesLocation = useFilesNavStore((s) => s.location);
  const bindFilesProject = useFilesNavStore((s) => s.bindProject);
  const navigateToRealFolder = useFilesNavStore((s) => s.navigateToRealFolder);
  const navigateToVirtualPath = useFilesNavStore((s) => s.navigateToVirtualPath);
  const locationMutationPending = useFilesNavStore((s) => s.locationMutationPending);
  const projectFolders = useFoldersStore((s) => (projectId ? s.byProject[projectId] : undefined));
  const projectFoldersLoading = useFoldersStore((s) => (projectId ? (s.loadingByProject[projectId] ?? false) : false));
  const fetchFolders = useFoldersStore((s) => s.fetchFolders);
  const activeFilesLocation = useMemo(
    () =>
      projectId && filesLocation?.projectId === projectId
        ? filesLocation
        : projectId
          ? { projectId, realFolderId: null, virtualPath: [] }
          : null,
    [filesLocation, projectId],
  );
  const folderCrumbs =
    mode === "files" && activeFilesLocation && projectFolders
      ? buildFilesBreadcrumbs(activeFilesLocation, projectFolders).slice(1)
      : [];

  // The project you are looking at IS the active project: every new-chat
  // composer (this tab's included) resolves its target from `activeProjectId`,
  // so claim it on mount instead of only when the rail's "+" is clicked.
  useEffect(() => {
    if (projectId) setActiveProjectId(projectId);
  }, [projectId, setActiveProjectId]);

  useEffect(() => {
    if (projectId) bindFilesProject(projectId);
  }, [bindFilesProject, projectId]);

  useEffect(() => {
    if (
      !projectId ||
      !activeFilesLocation ||
      workspace.filesSettledProjectId !== projectId ||
      projectFolders === undefined ||
      projectFoldersLoading ||
      locationMutationPending > 0
    ) {
      return;
    }
    const resolved = resolveFilesLocation(
      activeFilesLocation,
      projectFolders,
      workspace.files.filter((file) => file.projectId === projectId),
    );
    if (
      resolved.realFolderId !== activeFilesLocation.realFolderId ||
      resolved.virtualPath.join("\0") !== activeFilesLocation.virtualPath.join("\0")
    ) {
      navigateToVirtualPath(projectId, resolved.realFolderId, resolved.virtualPath);
    }
  }, [
    activeFilesLocation,
    locationMutationPending,
    navigateToVirtualPath,
    projectFolders,
    projectFoldersLoading,
    projectId,
    workspace.files,
    workspace.filesSettledProjectId,
  ]);

  // §27: the Canvas tab folded into the unified Files tab. Normalize the legacy
  // `/projects/:id/canvas` URL to `/files` in grid view so deep links keep working.
  useEffect(() => {
    if (!projectId || !location.pathname.endsWith("/canvas")) return;
    setFilesView("grid");
    navigate(`/projects/${projectId}/files`, { replace: true });
  }, [location.pathname, navigate, projectId, setFilesView]);

  const mobileViewport = useMobileViewport();

  // Servers are no longer sold here; the Server view stays only for a project that has one.
  const hasServer = useProjectHasRuntimeServer(projectId ?? null);
  useEffect(() => {
    if (projectId && mode === "server" && hasServer === false) navigate(`/projects/${projectId}`, { replace: true });
  }, [hasServer, mode, navigate, projectId]);

  const handleModeChange = useCallback(
    (next: ProjectViewMode) => {
      if (!projectId) return;
      const base = `/projects/${projectId}`;
      // On phones the tab row switches views in place; pushing a history entry
      // per tab would make the back arrow step through tabs instead of leaving
      // the project. Desktop keeps pushed entries.
      navigate(next === "chats" ? base : `${base}/${next}`, { replace: mobileViewport });
    },
    [mobileViewport, navigate, projectId],
  );

  const handleNewChat = useCallback(() => {
    if (!projectId) return;
    setActiveProjectId(projectId);
    rememberLastProject(projectId);
    navigate(...newChatNavigation(window.location.pathname, window.location.search));
  }, [navigate, projectId, setActiveProjectId]);

  const projectShellRef = useRef<HTMLDivElement | null>(null);
  // A cold launch on a shared project link has nothing to pop, so the fallback is
  // the project list rather than wherever history happens to point. Mobile tab
  // switches replace the entry (see handleModeChange), which swaps out the
  // "default" location.key — react-router's history index (0 on the first entry,
  // preserved across replaces) still identifies the cold-launch case.
  const leaveProject = useCallback(() => {
    const historyIndex = (window.history.state as { idx?: number } | null)?.idx;
    if (location.key === "default" || historyIndex === 0) {
      navigate("/projects", { viewTransition: true });
      return;
    }
    navigate(-1);
  }, [location.key, navigate]);
  const popProject = useMobileEdgeSwipeBack({
    enabled: mobileViewport,
    targetRef: projectShellRef,
    onBack: leaveProject,
  });

  // The project's browser: the most recent tab, or a new one.
  const handleOpenBrowser = useCallback(() => projectId && openProjectBrowser(projectId), [projectId]);

  const handlePublish = useCallback(() => {
    if (projectId) navigate(`/projects/${projectId}/settings?tab=publishing`);
  }, [navigate, projectId]);

  const handleOpenApps = useCallback(() => {
    const from = `${location.pathname}${location.search}${location.hash}`;
    navigate(buildAgentToolsPath({ ...(projectId ? { projectId } : {}), from }), {
      viewTransition: true,
    });
  }, [location.hash, location.pathname, location.search, navigate, projectId]);

  // "Edit with AI" from the standalone Files page (no live composer): the modal
  // has already queued the file into the composer store; spin up a fresh chat
  // in this project and land in it so its composer drains the attachment.
  const handleEditWithAINavigate = useCallback(
    async (targetProjectId: string) => {
      // The tab is captured before the request, not after it: switching tabs
      // while the task is being created would otherwise land the new chat in
      // whichever tab is active when it returns.
      const navigateOwned = beginTabOwnedNavigation();
      try {
        const task = await createTask({ projectId: targetProjectId });
        navigateOwned(`/tasks/${encodeURIComponent(task.id)}`);
      } catch (err) {
        toast.error(`Couldn't start a chat: ${err instanceof Error ? err.message : "unknown"}`);
      }
    },
    [beginTabOwnedNavigation],
  );

  useEffect(() => {
    // Cached projects make the page useful immediately, but they are only a
    // warm-start seed. The store coalesces concurrent callers and keeps the
    // current list mounted while this request revalidates it.
    void fetchProjects();
  }, [fetchProjects]);

  useEffect(() => {
    // The cached list stays visible while this project's own page revalidates
    // it. Reading the project, not the team's newest chats, is what lists a
    // quiet project's older chats too. A failed read keeps the cached rows;
    // the next visit or project event retries.
    if (!projectId) return;
    void fetchProjectTasks(projectId)
      .catch(() => {})
      .finally(() => setTasksSettled(true));
  }, [fetchProjectTasks, projectId]);

  // The agent tidies Files from a chat, not this page. Refetch when the tab
  // regains focus so folders/moves made elsewhere show up without a reload.
  const refreshWorkspaceFiles = workspace.refreshFiles;
  useEffect(() => {
    if (!projectId) return;
    const onVisible = () => {
      if (document.hidden) return;
      void refreshWorkspaceFiles();
      void fetchFolders(projectId);
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [projectId, refreshWorkspaceFiles, fetchFolders]);
  // A teammate's chat or Files write lands while this page is open: refresh live.
  useProjectFilesLiveRefresh(projectId, refreshWorkspaceFiles);
  const projectComputerStarting = useProjectComputerStarting(projectId);

  if (!projectId) {
    return (
      <div className="flex h-app-screen min-h-0 flex-1 items-center justify-center px-[var(--app-inset-left)] pt-[var(--app-inset-top)] pr-[var(--app-inset-right)] pb-[var(--app-inset-bottom)] text-text-muted">
        Missing <code className="font-mono">projectId</code> in URL.
      </div>
    );
  }

  const handleActivityOpenChange = (open: boolean) => {
    setActivityOpen(open);
    if (open) setSharingOpen(false);
  };
  const handleSharingOpenChange = (open: boolean) => {
    setSharingOpen(open);
    if (open) setActivityOpen(false);
  };
  const historyTrigger = (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label="History"
      className="size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
    >
      <Clock className="size-3.5" />
    </Button>
  );
  const sharingTrigger = (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label="Sharing"
      className="size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
    >
      <LinkIcon className="size-3.5" />
    </Button>
  );
  const sharingPanel = project ? (
    <ProjectSharePanel
      mode="chat"
      project={{ ...project, collaborators: workspace.collaborators }}
      teamName={authUser?.teamName ?? null}
      teamMembers={workspace.teamMembers}
      shareUrl={workspace.shareUrl}
      busy={workspace.collaborationBusy}
      onCopyLink={workspace.handleCopyShareLink}
      onChangeVisibility={workspace.handleChangeVisibility}
      onChangeDefaultAccess={workspace.handleChangeDefaultAccess}
      onAddCollaborator={workspace.handleAddCollaborator}
      onUpdateCollaborator={workspace.handleUpdateCollaborator}
      onDeleteCollaborator={workspace.handleDeleteCollaborator}
    />
  ) : null;
  // The phone header's own controls; a desktop's live in `ProjectHeaderActions`.
  const mobileHeaderActions = (
    <div className="flex shrink-0 items-center gap-1">
      <MobileActionDrawer
        open={activityOpen}
        onOpenChange={handleActivityOpenChange}
        title="History"
        trigger={historyTrigger}
      >
        <ProjectActivityFeed activity={workspace.activity} />
      </MobileActionDrawer>
      {sharingPanel ? (
        <MobileActionDrawer
          open={sharingOpen}
          onOpenChange={handleSharingOpenChange}
          title="Sharing"
          trigger={sharingTrigger}
        >
          {sharingPanel}
        </MobileActionDrawer>
      ) : null}
      <ProjectCapabilitiesMenu
        projectId={projectId}
        taskId={null}
        from={`${location.pathname}${location.search}${location.hash}`}
        onOpenSkills={() => handleModeChange("skills")}
      />
    </div>
  );

  const mobileProjectViews: MobileNavRowItem[] = [
    { key: "chats", label: "Chats", icon: LayoutList },
    { key: "files", label: "Files", icon: FolderClosed },
    ...(hasServer ? [{ key: "server", label: "Server", icon: Server }] : []),
    { key: "settings", label: "Settings", icon: Settings },
    { key: "skills", label: "Skills", icon: BookOpen },
  ].map((item) => ({
    ...item,
    active: mode === item.key,
    onSelect: () => handleModeChange(item.key as ProjectViewMode),
  }));
  const mobileProjectExits: MobileNavRowItem[] = [
    ...(browserTabsShown(projectId)
      ? [{ key: "browser", label: "Browser", icon: Globe, onSelect: handleOpenBrowser }]
      : []),
    { key: "apps", label: "Apps", icon: Puzzle, onSelect: handleOpenApps },
    { key: "new", label: "New chat", icon: Plus, onSelect: handleNewChat },
  ];

  return (
    <div
      ref={projectShellRef}
      // Same sizing pair as AgentV2Page's root: `h-app-screen` for a standalone
      // mount, `min-h-0 flex-1` so the shell's fixed header row doesn't push the
      // docked composer's bottom edge off-screen.
      className="style-mira flex h-app-screen min-h-0 flex-1 px-[var(--app-inset-left)] pt-[var(--app-inset-top)] pr-[var(--app-inset-right)] pb-[var(--app-inset-bottom)] bg-background text-foreground not-phone:max-lg:pl-[max(3rem,var(--app-inset-left))]"
    >
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {mobileViewport ? (
          <>
            <MobileSurfaceHeader
              title={project?.name ?? "Loading project…"}
              canEdit={Boolean(project?.currentUserCanEdit) && project?.kind !== "inbox"}
              onRename={(next) => project && void updateProject(project.id, { name: next })}
              onBack={popProject}
              backLabel="Back to projects"
              actions={mobileHeaderActions}
            />
            <MobileSurfaceNavRow ariaLabel="Project views" views={mobileProjectViews} exits={mobileProjectExits} />
          </>
        ) : null}
        {/* Rendered conditionally, not CSS-hidden: the header's actions hold portaled
            popovers, and a second hidden copy would mount duplicate PopoverContent
            sharing the same controlled open state and aria ids. */}
        {mobileViewport ? null : (
          <header className="relative flex min-h-14 shrink-0 items-center justify-between gap-3 px-4 py-2">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <ProjectBreadcrumb
                projectId={projectId}
                projectName={project?.name ?? null}
                canRename={canRenameProject}
                mode={mode}
                folderCrumbs={folderCrumbs}
                renameRequest={renameRequest}
                onRename={(next) => project && void updateProject(project.id, { name: next })}
                onOpenFilesRoot={() => navigateToRealFolder(projectId, null)}
                onOpenFolder={(location) =>
                  navigateToVirtualPath(projectId, location.realFolderId, location.virtualPath)
                }
              />
            </div>
            <ProjectHeaderActions
              projectId={projectId}
              mode={mode}
              showServer={hasServer === true}
              canCreateChat={canEdit}
              {...(canRenameProject ? { onRename: () => setRenameRequest((n) => n + 1) } : {})}
              onNewChat={handleNewChat}
              onModeChange={handleModeChange}
              {...(browserTabsShown(projectId) ? { onOpenBrowser: handleOpenBrowser } : {})}
              onPublish={handlePublish}
              from={`${location.pathname}${location.search}${location.hash}`}
              sharingPanel={sharingPanel}
              activity={workspace.activity}
            />
          </header>
        )}

        <section className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {mode === "files" && (
            // Same bottom-edge deal as the other views: the tab bar owns the last
            // 56px, so the file rows and the canvas end above it.
            <div
              className={cn(
                "flex min-h-0 flex-1 flex-col overflow-hidden",
                TABLET_TOUCH_PANEL_CONTROLS,
                mobileViewport && MOBILE_NAV_RESERVE_CLASS,
              )}
              data-project-view="files"
            >
              {project?.filesMirrorIncomplete === true && (
                <div className="shrink-0 px-4 pb-2">
                  <IncompleteFilesMirrorBanner incomplete />
                </div>
              )}
              <FilesWorkspace
                view={filesView}
                onViewChange={setFilesView}
                workspaceModelEnabled={project?.workspaceModelEnabled === true}
                footer={
                  <FilesStatusBar
                    files={workspace.files}
                    folders={workspace.folders}
                    catalogReady={workspace.catalogReady}
                    canUpload={canEdit && fileMutationsReady && project?.workspaceModelEnabled !== true}
                  />
                }
                uploadManager={workspace.fileUploadManager}
                computerStarting={projectComputerStarting}
                grid={
                  <ProjectCanvas
                    projectId={projectId}
                    canEdit={canEdit && fileMutationsReady && project?.workspaceModelEnabled !== true}
                    fileCatalog={{
                      files: workspace.files,
                      ready: workspace.catalogReady,
                      error: workspace.filesError ?? workspace.foldersError,
                      onRetry: () => void workspace.refreshCatalog(),
                    }}
                    onFilesChanged={workspace.refreshFiles}
                    onUploadFiles={workspace.handleUploadFiles}
                    onOpenTask={(taskId) => navigate(`/tasks/${taskId}`)}
                    onOpenFullPreview={(taskId, sessionId, filePath) => {
                      const params = buildAgentV2RouteSearchParams(new URLSearchParams(), {
                        mode: "preview",
                        filePath,
                      });
                      params.set(AGENT_V2_SESSION_PARAM, sessionId);
                      navigate(`/tasks/${encodeURIComponent(taskId)}?${params.toString()}`);
                    }}
                    onEditWithAINavigate={handleEditWithAINavigate}
                    onCreateChat={handleNewChat}
                  />
                }
                list={
                  <ProjectFilesPanel
                    projectId={projectId}
                    workspace={workspace}
                    canEdit={canEdit}
                    workspaceModelEnabled={project?.workspaceModelEnabled === true}
                    onEditWithAINavigate={handleEditWithAINavigate}
                  />
                }
                {...(canEdit && fileMutationsReady && project?.workspaceModelEnabled !== true
                  ? {
                      listActions: {
                        newFolder: (parentFolderId) => void workspace.handleAddFolder(parentFolderId),
                        addFile: (parentFolderId) => workspace.handleAddFile(parentFolderId),
                      },
                    }
                  : {})}
              />
            </div>
          )}

          {mode === "chats" && (
            <ProjectChatsTab
              loading={!tasksSettled || tasksLoading || !projectChatsSettled}
              tasks={projectTasks}
              mobile={mobileViewport}
              canCreateChat={canEdit}
              onOpen={(taskId) => navigate(`/tasks/${taskId}`, { viewTransition: true })}
            />
          )}

          {mode === "settings" && (
            <div
              className={cn(
                "min-h-0 flex-1 overflow-hidden",
                TABLET_TOUCH_PANEL_CONTROLS,
                mobileViewport && MOBILE_NAV_RESERVE_CLASS,
              )}
            >
              <ProjectSettingsContent />
            </div>
          )}

          {mode === "server" && hasServer !== false && (
            // The tab bar owns the bottom edge on a phone, so the panel ends above it.
            <div
              className={cn(
                "flex min-h-0 flex-1 flex-col overflow-hidden",
                TABLET_TOUCH_PANEL_CONTROLS,
                mobileViewport && MOBILE_NAV_RESERVE_CLASS,
              )}
            >
              <ServerRuntimePanel
                projectId={projectId}
                projectName={project?.name ?? "this project"}
                purchases={false}
              />
            </div>
          )}

          {mode === "skills" && (
            <div
              className={cn("flex min-h-0 flex-1 flex-col overflow-hidden", mobileViewport && MOBILE_NAV_RESERVE_CLASS)}
            >
              <ProjectSkillsView projectId={projectId} fromPath={location.pathname} />
            </div>
          )}
        </section>
      </main>
    </div>
  );
}

// Recents' 40px desktop gutters; the bottom belongs to the docked composer.
// Phones always clear the fixed tab bar, plus the docked composer when the
// viewer can start a chat.
function chatsTabBodyPadding(composerDocked: boolean): string {
  return cn("p-4", mobileTabBarReserveClass(composerDocked), "not-phone:px-10 not-phone:pt-[14px] not-phone:pb-0");
}

function ProjectChatsTab({
  loading,
  tasks,
  mobile,
  canCreateChat,
  onOpen,
}: {
  loading: boolean;
  tasks: Parameters<typeof ProjectChatsList>[0]["tasks"];
  mobile: boolean;
  canCreateChat: boolean;
  onOpen: (taskId: string) => void;
}): ReactElement {
  return (
    // Clip, not hidden, as the chat pane does: a hidden column is still a scroll
    // container the browser moves to reveal the caret, with no way back.
    <div className="flex min-h-0 flex-1 flex-col overflow-clip">
      <ProjectChatsTabBody
        loading={loading}
        tasks={tasks}
        mobile={mobile}
        composerDocked={canCreateChat}
        onOpen={onOpen}
      />
      {/* Docked to the bottom edge on the same strip a chat's composer uses
          (`ChatComposerFooter`: pt-2 pb-2, with more desktop bottom breathing room),
          so both surfaces dock the composer and neither can scroll it away. The list keeps this page's
          gutters instead of the chat's, so composer and rows stay aligned. On
          phones the composer positions itself fixed and the wrapper collapses.
          Past the phone it renders in Maia, like the Recents and chat composers; phones keep Mira.
          `data-project-composer` gives its context button the chat composer's 36px pill (maia.css). */}
      {canCreateChat ? (
        <ChatComposerStyleScope maia={!mobile}>
          <div data-project-composer="" className="shrink-0 not-phone:px-10 not-phone:pt-2 not-phone:pb-2">
            <FloatingNewChatComposer ariaLabel="Start a new chat" />
          </div>
        </ChatComposerStyleScope>
      ) : null}
    </div>
  );
}

function ProjectChatsTabBody({
  loading,
  tasks,
  mobile,
  composerDocked,
  onOpen,
}: {
  loading: boolean;
  tasks: Parameters<typeof ProjectChatsList>[0]["tasks"];
  mobile: boolean;
  composerDocked: boolean;
  onOpen: (taskId: string) => void;
}): ReactElement {
  const { archiveChat, toggleRead, renameChat, readOnOpen } = useMobileChatRowActions();
  const [renameTarget, setRenameTarget] = useState<{ id: string; title: string } | null>(null);
  if (loading && tasks.length === 0) {
    return (
      <div className={cn("min-h-0 flex-1 overflow-auto", chatsTabBodyPadding(composerDocked))}>
        <div className="flex flex-col gap-2 overflow-hidden rounded-lg border bg-background p-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={`chat-skeleton-${i}`} className="h-12 w-full rounded-md" />
          ))}
        </div>
      </div>
    );
  }

  if (tasks.length === 0) {
    return (
      <div
        className={cn(
          "flex min-h-0 flex-1 items-center justify-center overflow-auto px-6 phone:items-start phone:pt-16",
          mobile && mobileTabBarReserveClass(composerDocked),
        )}
      >
        <Empty className="p-0">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <LayoutList className="size-[18px]" />
            </EmptyMedia>
            <EmptyTitle className="text-lg">No chats yet</EmptyTitle>
            <EmptyDescription>Start a chat to design and iterate in this project.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  if (mobile) {
    return (
      <div
        className={cn("recents-mobile-gutters min-h-0 flex-1 overflow-auto", mobileTabBarReserveClass(composerDocked))}
      >
        <MobileProjectChatsList
          tasks={tasks}
          onOpen={onOpen}
          onRead={readOnOpen}
          onRename={setRenameTarget}
          onArchive={(task) => archiveChat(task.id, task.title)}
          onToggleRead={(task) => toggleRead(task.id, task.activityAt, task.unread)}
        />
        <MobileRenameChatSheet
          open={renameTarget !== null}
          currentTitle={renameTarget?.title ?? ""}
          onOpenChange={(next) => {
            if (!next) setRenameTarget(null);
          }}
          onSubmit={(title) => {
            if (renameTarget) renameChat(renameTarget.id, title);
          }}
        />
      </div>
    );
  }

  return <ProjectChatsList tasks={tasks} onOpen={onOpen} className={chatsTabBodyPadding(composerDocked)} />;
}
