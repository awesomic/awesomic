import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { usePane } from "@/components/tabs/pane-router";
import { useSinglePane } from "@/components/tabs/use-single-pane";
import {
  type AgentViewPanelMode,
  type AgentViewPanelVisibility,
  resolveAgentViewPanelItems,
} from "@/components/task/agent-view-items";
import { useIsTabletCompact } from "@/components/ui";
import { tabTargetForRoute } from "@/hooks/use-tab-route-sync";
import { buildAgentToolsPath } from "@/lib/agent-tools-routes";
import {
  AGENT_V2_SESSION_PARAM,
  type AgentV2RouteMode,
  type AgentV2RouteState,
  type AgentV2RouteWrite,
  type AgentV2VideoRouteTarget,
  buildAgentV2RouteSearchParams,
  readAgentV2RouteState,
  videoRouteTargetFromState,
} from "@/lib/agent-v2-route-state";
import { resolveAppRuntimeRouteMode } from "@/lib/app-runtime-access";
import {
  chatPaneOf,
  chatSearchOf,
  chatSplitRatio,
  chatViewOfPath,
  companionPaneOf,
  companionPathOf,
  isStandaloneViewSearch,
  resolveViewOpen,
  shouldHoistPanels,
  standaloneViewPath,
  standaloneViewSearch,
  viewTabFollowsChat,
  viewTabOwners,
  viewTabTarget,
} from "@/lib/chat-view-tabs";
import { rememberLastProject } from "@/lib/last-project";
import { mobileHistoryNavOptions } from "@/lib/mobile-history";
import { newChatNavigation } from "@/lib/new-chat-destination";
import { chatOffersServer, shouldCloseServerPanel } from "@/lib/rail-parity";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { useVideoStudioEnabled } from "@/lib/video-studio-availability";
import { flushVideoCanvasBeforeExit, useVideoRouteModeSync } from "@/lib/video-studio-navigation";
import { type ChatViewsEntry, canCloseViewTab, useChatViewsStore } from "@/stores/chat-views-store";
import { holdPinnedGeneration, useCommentStore } from "@/stores/comment-store";
import { useFilesViewStore } from "@/stores/files-view-store";
import { useProjectStore } from "@/stores/project-store";
import { type TabTarget, useTabsStore } from "@/stores/tabs-store";
import { useVideoStudioStore } from "@/stores/video-studio-store";

type ViewMode = AgentV2RouteMode;
type RouteWriteOptions = { replace?: boolean };
/** Whether a view opened from the chat takes the keyboard: a header or launcher click does, a link in the transcript does not. */
/** `reuse`: a plain "open this view", which leaves an open tab of it on the file it shows. */
type ViewOpenOptions = { focus?: boolean; background?: boolean; reuse?: boolean };

const VIDEO_UNSAVED_MESSAGE =
  "Your video changes aren't saved yet. Wait for saving or resolve the timeline conflict before leaving.";

/** The view an address names, as a route write; the retired Canvas is Files. */
function viewRouteOf(state: AgentV2RouteState): Partial<AgentV2RouteState> {
  if (state.mode === "canvas") return { mode: "files", filePath: null };
  return {
    mode: state.mode,
    filePath: state.filePath,
    folderPath: state.folderPath,
    ...videoRouteTargetFromState(state),
  };
}

function storedViewFraction(): number | null {
  try {
    const value = Number.parseFloat(window.localStorage.getItem(STORAGE_KEYS.chatSplitPanelFraction) ?? "");
    return Number.isFinite(value) && value > 0 && value < 1 ? value : null;
  } catch {
    return null;
  }
}

/**
 * The chat page's views and how it reaches them: the route it reads, the panel
 * it shows, and every write that opens or closes one. On a desktop in the tab
 * workspace the chat hoists its views: a write that would open a panel opens
 * that view as its own tab beside the chat instead (`openTabBeside`), and the
 * chat's own address stays the bare chat. Elsewhere — a phone, an embedded
 * chat, the shell-less route, a view tab itself — the page splits as before.
 */
/** Whether any tab — the chat or one of its views, shown or kept alive hidden — still holds `taskId`. */
function chatHasTab(taskId: string): boolean {
  const suffix = `/${taskId}`;
  return useTabsStore.getState().tabs.some((tab) => chatViewOfPath(tab.path)?.chatPath.split("?")[0]?.endsWith(suffix));
}

/**
 * Whether this page is a view tab whose own chat is on screen in another pane.
 * Such a page follows the chat's session stream instead of opening a second
 * one (`AgentSessionProvider` `follow`): the chat applies every event once —
 * streamed text, replay, chime — and the view tab reads the chat's live store
 * and status. Once the chat leaves the screen — its tab closed, or hidden behind
 * the view on a window that shows one pane at a time — the view tab streams itself.
 */
export function useViewTabFollowsChat(): boolean {
  const pane = usePane();
  const location = useLocation();
  const fullViewInPane = pane !== null && readAgentV2RouteState(new URLSearchParams(location.search)).layout === "full";
  const chatPath = `${location.pathname}${chatSearchOf(location.search)}`;
  const singlePane = useSinglePane();
  return useTabsStore((state) =>
    viewTabFollowsChat({
      layout: state.layout,
      tabs: state.tabs,
      chatPath,
      fullViewInPane,
      focusedPaneId: state.focusedPaneId,
      singlePane,
    }),
  );
}

export function useChatViewRouting({ mobileViewport, embedded }: { mobileViewport: boolean; embedded: boolean }) {
  const pane = usePane();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const routeState = useMemo(() => readAgentV2RouteState(searchParams), [searchParams]);
  const explicitSessionId = searchParams.get(AGENT_V2_SESSION_PARAM);
  const tabletCompact = useIsTabletCompact();
  const hoisting = shouldHoistPanels({
    inPane: pane !== null,
    mobileViewport,
    tabletCompact,
    embedded,
    layout: routeState.layout,
  });
  // Where the chat's views are launched from: the header's launcher when they open
  // as tabs beside the chat, and on an upright iPad, where they open over it and a
  // rail would take a column the chat needs. Elsewhere the page's right rail.
  const viewsInHeader = hoisting || (tabletCompact && !embedded);
  const fullViewInPane = pane !== null && routeState.layout === "full";
  // A full-view panel tab never shows its chat: the page does not mount it behind the panel and its scroll hooks stand down.
  const chatBehindFullView = fullViewInPane && !mobileViewport && !embedded;
  const chatPath = `${location.pathname}${chatSearchOf(location.search)}`;

  const hoistingRef = useRef(hoisting);
  hoistingRef.current = hoisting;
  const paneRef = useRef(pane);
  paneRef.current = pane;
  const chatPathRef = useRef(chatPath);
  chatPathRef.current = chatPath;
  /** The page's root, measured for the share of a split the chat keeps. */
  const chatShellRef = useRef<HTMLDivElement | null>(null);
  /** Late-bound by `useChatViewActions`: the chat's name and project, for its views' tabs. */
  const chatTitleRef = useRef<string | null>(null);
  const projectIdRef = useRef<string | null>(null);
  const hideSplitRef = useRef<() => void | Promise<void>>(() => {});

  // While hoisting the page itself never leaves the chat, whatever asks it to.
  const [mode, setRawMode] = useState<ViewMode>(() => (hoisting ? "chat" : routeState.mode));
  const setMode = useCallback<Dispatch<SetStateAction<ViewMode>>>(
    (next) =>
      setRawMode((current) => {
        const value = typeof next === "function" ? next(current) : next;
        return hoistingRef.current ? "chat" : value;
      }),
    [],
  );
  useEffect(() => {
    if (hoisting && mode !== "chat") setRawMode("chat");
  }, [hoisting, mode]);
  const [lastVideoTarget, setLastVideoTarget] = useState<AgentV2VideoRouteTarget | null>(() =>
    videoRouteTargetFromState(routeState),
  );
  const [selectorPath, setSelectorPath] = useState<string | null>(() => routeState.filePath);
  // The address can move from outside the page — a chat pointing its Preview tab at another file,
  // Back. The selection follows it in that same render: an effect would leave one render that reads
  // the old file against the new address, and the preview's normalizer would write the old file back.
  const [selectorRouteFilePath, setSelectorRouteFilePath] = useState(routeState.filePath);
  if (selectorRouteFilePath !== routeState.filePath) {
    setSelectorRouteFilePath(routeState.filePath);
    setSelectorPath(routeState.filePath);
  }

  /** A view tab: whether its chat is on screen in another pane, so closing it is the way back. */
  const chatOnScreen = useTabsStore(
    (state) => fullViewInPane && chatPaneOf(state.layout, state.tabs, chatPath) !== null,
  );
  /** A hoisting chat: what its companion pane shows, so the composer knows which artifact sits beside it. */
  const companionPath = useTabsStore((state) =>
    hoisting ? companionPathOf(state.layout, state.tabs, chatPath) : null,
  );
  const companion = useMemo(
    () => (companionPath ? (chatViewOfPath(companionPath)?.state ?? null) : null),
    [companionPath],
  );

  const viewTarget = useCallback((next: AgentV2RouteWrite): TabTarget | null => {
    if (next.mode === "chats") {
      const projectId = projectIdRef.current;
      return projectId
        ? { kind: "preview", path: `/projects/${encodeURIComponent(projectId)}/chats`, title: "Chats" }
        : null;
    }
    return viewTabTarget(chatPathRef.current, next, chatTitleRef.current);
  }, []);

  /** Opens a view of this chat as its own tab, beside the chat's pane: the one split system. */
  const openView = useCallback(
    (next: AgentV2RouteWrite, { focus = false, background = false, reuse = false }: ViewOpenOptions = {}) => {
      const anchorTabId = paneRef.current?.tabId;
      const target = viewTarget(next);
      if (!anchorTabId || !target) return;
      const store = useTabsStore.getState();
      const decision = resolveViewOpen({
        layout: store.layout,
        tabs: store.tabs,
        chatPath: chatPathRef.current,
        targetPath: target.path,
        reuse,
      });
      // A view the chat has a tab for is that tab: never a second one. A specific address points it at it.
      const pointAt = (tabId: string) => {
        if (!decision.navigate) return;
        store.navigateTab(tabId, { ...target, path: decision.navigate });
        // The window shows that tab, so the window moves with it.
        const after = useTabsStore.getState();
        if (after.activeTabId === tabId) after.activateTab(tabId);
      };
      if (background) {
        if (decision.kind === "focus" || decision.tabId) return;
        store.openTab(target, { background: true });
        return;
      }
      if (decision.kind === "focus") {
        pointAt(decision.tabId);
        if (focus) store.focusPane(decision.paneId);
        return;
      }
      const width = chatShellRef.current?.getBoundingClientRect().width ?? 0;
      // The tab keeps its place; pointing it at the address afterwards moves what it shows, not where it is.
      store.openTabBeside({ ...target, path: decision.path }, anchorTabId, {
        replacePaneId: decision.replacePaneId,
        focus,
        ratio: chatSplitRatio(width, storedViewFraction()),
      });
      if (decision.tabId) pointAt(decision.tabId);
    },
    [viewTarget],
  );

  /**
   * Opens a view of this chat as a tab of its own that takes the whole window, leaving the chat and its split as
   * they were. False where there is no tab workspace to open it in (a phone, an embedded chat). `sessionId`
   * names the session the view reads its file from when that is not the chat's current one (an archived result).
   */
  const openViewFullscreen = useCallback(
    (next: Partial<AgentV2RouteState>, { sessionId }: { sessionId?: string } = {}): boolean => {
      const anchorTabId = paneRef.current?.tabId;
      const target = viewTarget(next);
      if (!hoistingRef.current || !anchorTabId || !target) return false;
      useTabsStore.getState().openTab({
        ...target,
        path: standaloneViewPath(target.path, sessionId),
        openedFrom: anchorTabId,
      });
      return true;
    },
    [viewTarget],
  );

  // Every route write goes through here. While hoisting, one that would open a
  // panel opens that view beside the chat instead, and the address stays the chat's.
  const writeRoute = useCallback(
    (next: AgentV2RouteWrite, options: RouteWriteOptions | undefined, viewOptions: ViewOpenOptions) => {
      if (hoistingRef.current) {
        const resolved = readAgentV2RouteState(buildAgentV2RouteSearchParams(new URLSearchParams(), next));
        if (resolved.mode !== "chat") {
          openView(next, viewOptions);
          return;
        }
      }
      setSearchParams((current) => buildAgentV2RouteSearchParams(current, next), options);
    },
    [openView, setSearchParams],
  );
  const updateRouteState = useCallback(
    (next: AgentV2RouteWrite, options?: RouteWriteOptions) => writeRoute(next, options, {}),
    [writeRoute],
  );
  // The one writer every chat <-> panel transition goes through. Opening and
  // closing the panel replace the same history entry on a phone, so one back
  // press leaves the chat instead of stepping through panel states. The raw
  // writer stays for the URL normalisers, which replace on every viewport.
  const updatePanelRouteState = useCallback(
    (next: AgentV2RouteWrite, viewOptions: ViewOpenOptions = {}) =>
      writeRoute(next, mobileHistoryNavOptions(mobileViewport), viewOptions),
    [mobileViewport, writeRoute],
  );

  const canLeaveCanonicalRef = useRef<(() => boolean) | null>(null);
  useVideoRouteModeSync({
    routeMode: routeState.mode,
    currentMode: mode,
    canLeaveCanonicalRef,
    setMode,
    restoreVideoRoute: () => {
      updateRouteState({ mode: "video", filePath: null, ...lastVideoTarget }, { replace: true });
      toast.error(VIDEO_UNSAVED_MESSAGE);
    },
  });

  useEffect(() => {
    const target = videoRouteTargetFromState(routeState);
    if (target) setLastVideoTarget(target);
  }, [routeState]);

  const canLeaveVideoMode = useCallback(async (): Promise<boolean> => {
    const canvas = useVideoStudioStore.getState();
    const canLeave = await flushVideoCanvasBeforeExit({
      currentMode: mode,
      targetVideoProjectId: routeState.videoProjectId,
      activeVideoProjectId: canvas.projectId,
      flush: canvas.flush,
      canLeaveCanonical: canLeaveCanonicalRef.current,
    });
    if (!canLeave) toast.error(VIDEO_UNSAVED_MESSAGE);
    return canLeave;
  }, [mode, routeState.videoProjectId]);

  const filesView = useFilesViewStore((s) => s.view);
  const setFilesView = useFilesViewStore((s) => s.setView);

  // §27: the Canvas tab folded into the unified Files tab. Redirect legacy
  // `?view=canvas` links to Files in grid view so deep links keep working.
  useEffect(() => {
    if (mode !== "canvas") return;
    setFilesView("grid");
    setMode("files");
    updateRouteState({ mode: "files" }, { replace: true });
  }, [mode, setFilesView, setMode, updateRouteState]);

  // A link to one of this chat's views, followed from its transcript, opens beside
  // it straight away instead of visiting the chat's address first.
  const openViewLink = useCallback(
    (href: string): boolean => {
      if (!hoistingRef.current) return false;
      const view = chatViewOfPath(href);
      const [pathname] = href.split("?");
      if (!view || view.state.mode === "chat" || pathname !== chatPathRef.current.split("?")[0]) return false;
      openView(viewRouteOf(view.state), { focus: true });
      return true;
    },
    [openView],
  );

  // A hoisting chat reached with a view in its address — a deep link, Back, a
  // page's navigate, a tab restored from before views were tabs — opens that
  // view beside it and drops it from its own address.
  const paneVisible = pane?.visible ?? false;
  useEffect(() => {
    if (!hoisting || !paneVisible || routeState.mode === "chat") return;
    if (routeState.mode === "canvas") setFilesView("grid");
    openView(viewRouteOf(routeState));
    setSearchParams((current) => new URLSearchParams(chatSearchOf(`?${current.toString()}`)), { replace: true });
  }, [hoisting, openView, paneVisible, routeState, setFilesView, setSearchParams]);

  const selectPreviewPath = useCallback(
    async (path: string) => {
      // Preserve the video-studio guard: don't switch into preview (leaving
      // video mode) until any pending canvas flush has been confirmed.
      if (!(await canLeaveVideoMode())) return;
      if (!hoistingRef.current) {
        setSelectorPath(path);
        setMode("preview");
      }
      updatePanelRouteState({ mode: "preview", filePath: path });
    },
    [canLeaveVideoMode, setMode, updatePanelRouteState],
  );

  return {
    searchParams,
    routeState,
    explicitSessionId,
    hoisting,
    viewsInHeader,
    inPane: pane !== null,
    fullViewInPane,
    chatBehindFullView,
    chatOnScreen,
    companion,
    /** What the composer reads as "the artifact on screen": the view beside a hoisting chat, else its own route. */
    contextRouteState: (hoisting ? companion : null) ?? routeState,
    mode,
    setMode,
    lastVideoTarget,
    selectorPath,
    setSelectorPath,
    updateRouteState,
    updatePanelRouteState,
    openView,
    openViewFullscreen,
    openViewLink,
    canLeaveCanonicalRef,
    canLeaveVideoMode,
    filesView,
    setFilesView,
    selectPreviewPath,
    chatShellRef,
    chatPathRef,
    chatTitleRef,
    projectIdRef,
    hideSplitRef,
  };
}

export type ChatViewRouting = ReturnType<typeof useChatViewRouting>;

/**
 * The view controls of the chat page that need what the page learns later —
 * the selected artifact, the app runtime, the phone's back gesture: the rail
 * and launcher's mode changes, hiding the split, a view tab's way back, and
 * what the chat offers the strip's launcher.
 */
export function useChatViewActions({
  routing,
  taskId,
  projectId,
  hasServer,
  taskTitle,
  showAppPanel,
  taskMetadataResolved,
  existingAppRuntime,
  previewRoutePath,
  previewPath,
  cancelPendingFolderOpen,
  mobilePanelBack,
  latestVersion,
  versionPathFor,
}: {
  routing: ChatViewRouting;
  taskId: string;
  projectId: string | null;
  /** The project's own server, read by the page: `null` while the read is in flight. */
  hasServer: boolean | null;
  taskTitle: string;
  showAppPanel: boolean;
  /** Whether the chat's own task is known: a project cannot be ruled out before this. */
  taskMetadataResolved: boolean;
  existingAppRuntime: boolean | null;
  /** The file Preview opens on: the current selection's route path. */
  previewRoutePath: string | null;
  previewPath: string | null;
  cancelPendingFolderOpen: () => void;
  mobilePanelBack: { captureTrigger: () => void; armTriggerRestore: () => void };
  /** The session's newest version number and the file each version wrote (`useAgentV2SessionFacts`). */
  latestVersion: number;
  versionPathFor: (version: number) => string | null;
}) {
  const {
    hoisting,
    mode,
    setMode,
    selectorPath,
    setSelectorPath,
    lastVideoTarget,
    canLeaveVideoMode,
    updateRouteState,
    updatePanelRouteState,
    openView,
    companion,
    fullViewInPane,
    chatOnScreen,
  } = routing;
  routing.chatTitleRef.current = taskTitle;
  routing.projectIdRef.current = projectId;
  const navigate = useNavigate();
  const location = useLocation();
  const pane = usePane();
  const setActiveProjectId = useProjectStore((s) => s.setActiveProjectId);
  const setCommentMode = useCommentStore((s) => s.setCommentMode);
  const focusComment = useCommentStore((s) => s.focusComment);
  const setPinnedGeneration = useCommentStore((s) => s.setPinnedGeneration);
  const videoStudioEnabled = useVideoStudioEnabled();

  const visibility: AgentViewPanelVisibility = {
    showApp: showAppPanel,
    showServer: chatOffersServer(projectId, hasServer),
    showVideo: videoStudioEnabled && Boolean(projectId || lastVideoTarget),
    showSettings: Boolean(projectId),
  };
  /** The address a view opens on: Preview on the selected file, Video Studio back on its last project. */
  const viewRoute = useCallback(
    (nextMode: ViewMode): Partial<AgentV2RouteState> =>
      nextMode === "preview"
        ? { mode: "preview", filePath: previewRoutePath ?? selectorPath ?? previewPath }
        : { mode: nextMode, filePath: null, ...(nextMode === "video" && lastVideoTarget ? lastVideoTarget : {}) },
    [lastVideoTarget, previewPath, previewRoutePath, selectorPath],
  );

  /** Header Publish: Settings on its Publishing tab. A Settings tab that is open already is pointed at it. */
  const handleOpenPublishing = useCallback(async () => {
    if (!projectId) return;
    mobilePanelBack.captureTrigger();
    cancelPendingFolderOpen();
    if (!(await canLeaveVideoMode())) return;
    setMode("settings");
    setSelectorPath(null);
    updatePanelRouteState({ mode: "settings", filePath: null, settingsTab: "publishing" }, { focus: true });
  }, [
    canLeaveVideoMode,
    cancelPendingFolderOpen,
    mobilePanelBack.captureTrigger,
    projectId,
    setMode,
    setSelectorPath,
    updatePanelRouteState,
  ]);

  const handleModeChange = useCallback(
    async (nextMode: ViewMode) => {
      mobilePanelBack.captureTrigger();
      cancelPendingFolderOpen();
      if (nextMode === "app" && !showAppPanel) return;
      if (nextMode !== "video" && !(await canLeaveVideoMode())) return;
      setMode(nextMode);
      if (nextMode !== "preview") setSelectorPath(null);
      updatePanelRouteState(viewRoute(nextMode), { focus: true, reuse: true });
    },
    [
      canLeaveVideoMode,
      cancelPendingFolderOpen,
      mobilePanelBack.captureTrigger,
      setMode,
      setSelectorPath,
      showAppPanel,
      updatePanelRouteState,
      viewRoute,
    ],
  );

  useEffect(() => {
    const resolvedMode = resolveAppRuntimeRouteMode(mode, showAppPanel, existingAppRuntime);
    if (resolvedMode === mode) return;
    // An App tab this person may not open closes, rather than turning into a second copy of its chat.
    if (fullViewInPane && chatOnScreen && pane) {
      useTabsStore.getState().closeTab(pane.tabId);
      return;
    }
    setMode(resolvedMode);
    setSelectorPath(null);
    updateRouteState({ mode: resolvedMode, filePath: null }, { replace: true });
  }, [
    chatOnScreen,
    existingAppRuntime,
    fullViewInPane,
    mode,
    pane,
    setMode,
    setSelectorPath,
    showAppPanel,
    updateRouteState,
  ]);

  // The close itself, with no permission check of its own: exactly one layer asks,
  // and on a phone that is the exit gesture, which needs the answer before it
  // moves the panel — asking twice would flush the Video canvas twice.
  const applyHideSplit = useCallback(() => {
    mobilePanelBack.armTriggerRestore();
    setMode("chat");
    setSelectorPath(null);
    updatePanelRouteState({ mode: "chat", filePath: null });
  }, [mobilePanelBack.armTriggerRestore, setMode, setSelectorPath, updatePanelRouteState]);
  // The desktop path has no animation to hold back, so it asks and closes here.
  const handleHideSplit = useCallback(async () => {
    if (!(await canLeaveVideoMode())) return;
    applyHideSplit();
  }, [applyHideSplit, canLeaveVideoMode]);
  routing.hideSplitRef.current = applyHideSplit;

  // A Server view in a chat that has no project, or whose project has no
  // server, closes instead of showing an empty panel. It writes the URL with
  // the raw writer, which replaces the entry: a pushed one would leave the
  // rejected `?view=server` behind, and Back would land on it again. A view
  // that opened as its own tab closes as one, the way an App tab this person
  // may not open closes.
  useEffect(() => {
    if (!shouldCloseServerPanel({ mode, projectId, hasServer, taskMetadataResolved })) return;
    if (fullViewInPane && chatOnScreen && pane) {
      useTabsStore.getState().closeTab(pane.tabId);
      return;
    }
    setMode("chat");
    setSelectorPath(null);
    updateRouteState({ mode: "chat", filePath: null }, { replace: true });
  }, [
    chatOnScreen,
    fullViewInPane,
    hasServer,
    mode,
    pane,
    projectId,
    setMode,
    setSelectorPath,
    taskMetadataResolved,
    updateRouteState,
  ]);

  /**
   * A hoisting chat closes the view beside it — asking that view first, the way
   * its own close does: Video Studio saves its canvas or refuses with a toast.
   */
  const closeCompanion = useCallback(async () => {
    const { layout, tabs } = useTabsStore.getState();
    const companionPane = companionPaneOf(layout, tabs, routing.chatPathRef.current);
    if (!companionPane || !(await canCloseViewTab(companionPane.tabId))) return;
    useTabsStore.getState().closeTab(companionPane.tabId);
  }, [routing.chatPathRef]);

  /** The header's and launcher's view entry: open beside, or close the one already beside the chat. */
  const toggleView = useCallback(
    (nextMode: AgentViewPanelMode, options: { background?: boolean; toggle?: boolean } = {}) => {
      if (options.background) {
        openView(viewRoute(nextMode), { background: true });
        return;
      }
      if (options.toggle !== false && companion?.mode === nextMode) {
        void closeCompanion();
        return;
      }
      void handleModeChange(nextMode);
    },
    [closeCompanion, companion?.mode, handleModeChange, openView, viewRoute],
  );

  // A view tab whose chat is on screen beside it closes like any pane; Back to chat
  // is only for a view whose chat is not on screen.
  const closeOwnTab = useCallback(async () => {
    if (!pane || !(await canLeaveVideoMode())) return;
    useTabsStore.getState().closeTab(pane.tabId);
  }, [canLeaveVideoMode, pane]);
  // This view is an inner tab of its chat's split: the tab row above it names it and closes the split, so
  // the panel's own header drops the title and the close button.
  const singlePane = useSinglePane();
  const innerViewTabs =
    useTabsStore((state) => (pane ? viewTabOwners(state.tabs).has(pane.tabId) : false)) && !singlePane;
  // A view that opened as a tab of its own (fullscreen) closes like one, chat or no chat on screen.
  const standaloneView = fullViewInPane && isStandaloneViewSearch(location.search);
  const viewTabClose = fullViewInPane && (chatOnScreen || standaloneView) ? closeOwnTab : null;
  /**
   * Fullscreen from a split's view: the view opens as a tab of its own, taking the whole window, while the
   * split stays as it was. Null where the view has no tab workspace to open one in.
   */
  const openFullscreenTab = useMemo(() => {
    // `chatBehindFullView`: a view tab on a desktop, outside any embedded chat.
    if (!routing.chatBehindFullView || standaloneView || !pane) return null;
    return () => {
      const target = tabTargetForRoute(location.pathname, standaloneViewSearch(location.search));
      // Closing it goes back to the chat it grew out of, with its split as it was.
      const { tabs } = useTabsStore.getState();
      const openedFrom = viewTabOwners(tabs).get(pane.tabId) ?? pane.tabId;
      useTabsStore.getState().openTab({ ...target, openedFrom });
    };
  }, [location.pathname, location.search, pane, routing.chatBehindFullView, standaloneView]);

  const handleNewChat = useCallback(async () => {
    if (!projectId) {
      toast.error("This chat has no project context.");
      return;
    }
    if (!(await canLeaveVideoMode())) return;
    setActiveProjectId(projectId);
    rememberLastProject(projectId);
    navigate(...newChatNavigation(window.location.pathname, window.location.search));
  }, [canLeaveVideoMode, navigate, projectId, setActiveProjectId]);

  const handleOpenApps = useCallback(
    async (options: { background?: boolean } = {}) => {
      if (!(await canLeaveVideoMode())) return;
      const from = `${location.pathname}${location.search}${location.hash}`;
      const path = buildAgentToolsPath({ projectId, taskId, from });
      if (hoisting) {
        // Apps is a page of its own, not a view of the chat: an ordinary tab.
        const [pathname = path, query = ""] = path.split("?");
        useTabsStore.getState().openTab(tabTargetForRoute(pathname, query ? `?${query}` : ""), options);
        return;
      }
      navigate(path, { viewTransition: true });
    },
    [canLeaveVideoMode, hoisting, location.hash, location.pathname, location.search, navigate, projectId, taskId],
  );

  // The pin follows the picked version: picking one drops a comment set's pin
  // (`handleOpenCommentSet` re-pins after), so comments are never stamped with
  // a generation the preview no longer shows.
  const handleVersionPathSelect = useCallback(
    async (path: string | null): Promise<boolean> => {
      if (!(await canLeaveVideoMode())) return false;
      setPinnedGeneration(taskId, null);
      setSelectorPath(path);
      setMode("preview");
      updatePanelRouteState({ mode: "preview", filePath: path });
      return true;
    },
    [canLeaveVideoMode, setMode, setPinnedGeneration, setSelectorPath, taskId, updatePanelRouteState],
  );
  useEffect(() => holdPinnedGeneration(taskId, () => chatHasTab(taskId)), [taskId]);

  // A chat feedback-set card opens that generation's comments: pin the preview
  // to the set's version (mirrors the version picker), then enter comment mode
  // focused on the first comment so the user lands right on that feedback.
  const handleOpenCommentSet = useCallback(
    async (version: number, firstCommentId: string) => {
      // Legacy comments (sentinel 0) live on every generation — don't pin to a
      // non-existent version; open the current view and focus, where they show.
      const isLatest = version < 1 || version >= latestVersion;
      if (!(await handleVersionPathSelect(isLatest ? null : versionPathFor(version)))) return;
      setPinnedGeneration(taskId, isLatest ? null : version);
      setCommentMode(true, taskId);
      focusComment(firstCommentId);
    },
    [focusComment, handleVersionPathSelect, latestVersion, setCommentMode, setPinnedGeneration, taskId, versionPathFor],
  );

  // What this chat offers the strip's "+" launcher while it hoists its views.
  const registerViews = useChatViewsStore((s) => s.register);
  const unregisterViews = useChatViewsStore((s) => s.unregister);
  const { showApp, showServer, showVideo, showSettings } = visibility;
  const views = useMemo(
    () => resolveAgentViewPanelItems({ showApp, showServer, showVideo, showSettings }),
    [showApp, showServer, showVideo, showSettings],
  );

  const toggleViewRef = useRef(toggleView);
  toggleViewRef.current = toggleView;
  const paneTabId = pane?.tabId ?? null;
  // A view tab answers for itself when its chat, beside it, closes it.
  const canLeaveRef = useRef(canLeaveVideoMode);
  canLeaveRef.current = canLeaveVideoMode;
  const registerLeaveCheck = useChatViewsStore((s) => s.registerLeaveCheck);
  const unregisterLeaveCheck = useChatViewsStore((s) => s.unregisterLeaveCheck);
  useEffect(() => {
    if (!fullViewInPane || !paneTabId) return;
    const check = () => canLeaveRef.current();
    registerLeaveCheck(paneTabId, check);
    return () => unregisterLeaveCheck(paneTabId, check);
  }, [fullViewInPane, paneTabId, registerLeaveCheck, unregisterLeaveCheck]);
  // ⌥⌘1–6 belong to the chat the focused tab belongs to — the chat itself or a
  // view beside it — and only to its chat page: view tabs never hoist, so they
  // never listen, and exactly one page answers a press. The launcher reads the
  // focus itself, so moving focus between panes does not re-render this page.
  const shortcutsTabId = hoisting ? paneTabId : null;
  useEffect(() => {
    if (!hoisting || !paneTabId) return;
    const entry: ChatViewsEntry = {
      title: taskTitle,
      projectId,
      views,
      activeMode: companion?.mode ?? null,
      open: (nextMode, options) => toggleViewRef.current(nextMode, { ...options, toggle: false }),
    };
    registerViews(paneTabId, entry);
    return () => unregisterViews(paneTabId, entry);
  }, [companion?.mode, hoisting, paneTabId, projectId, registerViews, taskTitle, unregisterViews, views]);

  return {
    visibility,
    views,
    handleModeChange,
    handleOpenPublishing,
    applyHideSplit,
    handleHideSplit,
    toggleView,
    shortcutsTabId,
    viewTabClose,
    innerViewTabs,
    openFullscreenTab,
    standaloneView,
    handleNewChat,
    handleOpenApps,
    handleVersionPathSelect,
    handleOpenCommentSet,
  };
}
