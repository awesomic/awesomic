import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { announceHomeBoardStale } from "@/lib/home-board-stale";
import { archiveTask as archiveTaskApi, unarchiveTask as unarchiveTaskApi } from "../../api/tasks";
import {
  type PendingArchivedChat,
  selectRemainingLegacyArchiveIds,
  selectSettledArchivedChatIds,
} from "../../lib/archived-chat-suppression";
import { displayPaths } from "../../lib/display-paths";
import {
  orderProjectsByFavorites,
  PROJECT_RAIL_PREFERENCES_CHANGED_EVENT,
  type ProjectRailPreferences,
  parseArchivedChatIds,
  persistStoredProjectRailPreferences,
  readStoredProjectRailPreferences,
} from "../../lib/project-rail-preferences";
import {
  READ_RECEIPT_POLL_INTERVAL_MS,
  type ReadReceiptHeartbeatStamp,
  shouldSendReadReceipt,
} from "../../lib/read-receipt-timing";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { renameTaskTitle } from "../../lib/task-rename";
import { subscribeAppForeground } from "../../providers/foreground-recovery";
import { useAuthStore } from "../../stores/auth-store";
import { useDashboardSearchStore } from "../../stores/dashboard-search-store";
import { newestActivityIso, useInboxReadStore } from "../../stores/inbox-read-store";
import { useProjectFavoritesStore } from "../../stores/project-favorites-store";
import { useProjectStore } from "../../stores/project-store";
import { useSidebarNavigationStore } from "../../stores/sidebar-navigation-store";
import { restoreUnarchivedTask, snapshotTaskForUndo, useTaskStore } from "../../stores/task-store";
import type { NavSectionId } from "../nav/section-for-path";
import type { NavSection } from "../nav/sections";
import { useSidebar } from "../ui";
import {
  expandRailProject,
  isRailProjectExpanded,
  type RailProjectExpansionState,
  toggleRailProjectExpansion,
} from "./project-rail-state";
import { shouldKeepEditingFocus } from "./sidebar-focus";
import {
  SIDEBAR_RECENT_CHAT_LIMIT,
  selectRecentRailTasks,
  selectVisibleExpandedProjectIds,
} from "./sidebar-navigation-helpers";

export interface PersonalMiraSidebarProps {
  /** The section the sidebar shows: the panel beside the icon rail, or the open section of the phone's sheet. */
  navSection?: NavSectionId | undefined;
  /** The rail's sections, which the phone's sheet lists as its row of sections. */
  navSections?: readonly NavSection[] | undefined;
  user: { name: string; email: string; avatarUrl: string | null };
  homeActive?: boolean;
  recentsActive?: boolean;
  projectsActive?: boolean;
  newTaskActive?: boolean;
  skillsActive?: boolean;
  toolsActive?: boolean;
  feedbackActive?: boolean;
  scheduledActive?: boolean;
  trendsActive?: boolean;
  adminActive?: boolean;
  isAdmin?: boolean;
  activeProjectId?: string | null;
  activeTaskId?: string | null;
  showBillingStatus?: boolean;
  onOpenHome: () => void;
  onOpenRecents: () => void;
  onOpenProjects: () => void;
  onCreateProject: () => void;
  onOpenSkills: (projectId: string | null, taskId: string | null) => void;
  onOpenTools?: (projectId: string | null, taskId: string | null) => void;
  onOpenFeedback?: () => void;
  onOpenScheduled: () => void;
  onOpenTrends?: () => void;
  onOpenAdmin?: () => void;
  onSelectProject: (id: string) => void;
  onSelectTask: (id: string) => void;
  onNewTask: (projectId?: string) => void;
}

/**
 * Archives recorded before the server owned them. Read without clearing: an id
 * leaves storage only once its own POST has succeeded, so a reload, a
 * background kill or a dropped connection mid-migration retries it instead of
 * losing the archive intent and returning the chat to the sidebar.
 */
/** Ids this tab has already pushed, so a remount cannot double-fire the wave. */
const legacyMigrationAttempted = new Set<string>();

function readLegacyArchivedChatIds(): string[] {
  try {
    return parseArchivedChatIds(localStorage.getItem(STORAGE_KEYS.projectArchivedChats));
  } catch {
    return [];
  }
}

/** Drops one migrated id, and the key itself once nothing is left to retry. */
function forgetLegacyArchivedChatId(id: string): void {
  try {
    const remaining = selectRemainingLegacyArchiveIds(
      parseArchivedChatIds(localStorage.getItem(STORAGE_KEYS.projectArchivedChats)),
      [id],
    );
    if (remaining.length === 0) localStorage.removeItem(STORAGE_KEYS.projectArchivedChats);
    else localStorage.setItem(STORAGE_KEYS.projectArchivedChats, JSON.stringify(remaining));
  } catch {
    // A browser that refuses storage retries next load; archiving is idempotent.
  }
}

function readProjectsCollapsed(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEYS.projectRailSectionCollapsed) === "true";
  } catch {
    return false;
  }
}

function persistProjectsCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEYS.projectRailSectionCollapsed, String(collapsed));
  } catch {
    // Navigation remains usable when browser storage is unavailable.
  }
}

function readRecentsCollapsed(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEYS.recentsRailSectionCollapsed) === "true";
  } catch {
    return false;
  }
}

function persistRecentsCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEYS.recentsRailSectionCollapsed, String(collapsed));
  } catch {
    // Navigation remains usable when browser storage is unavailable.
  }
}

function focusDestination(): void {
  requestAnimationFrame(() => {
    if (shouldKeepEditingFocus(document.activeElement)) return;
    const target = document.querySelector<HTMLElement>("main h1, main [tabindex='-1'], main");
    if (!target) return;
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: true });
  });
}

export function usePersonalSidebarController(props: PersonalMiraSidebarProps) {
  const routeActiveProjectId = props.activeProjectId ?? null;
  const activeTaskId = props.activeTaskId ?? null;
  const query = useDashboardSearchStore((state) => state.query);
  const setQuery = useDashboardSearchStore((state) => state.setQuery);
  const clearQuery = useDashboardSearchStore((state) => state.clearQuery);
  const currentUserId = useAuthStore((state) => state.user?.id ?? null);
  const isImpersonating = useAuthStore((state) => state.isImpersonating);
  const impersonator = useAuthStore((state) => state.impersonator);
  const stopImpersonating = useAuthStore((state) => state.stopImpersonating);
  // Why the last exit failed, shown next to the exit that failed.
  const impersonationError = useAuthStore((state) => state.impersonationError);
  const projects = useSidebarNavigationStore((state) => state.projects);
  const resolvedActiveProjectId = useSidebarNavigationStore((state) => state.activeProjectId);
  const initialLoading = useSidebarNavigationStore((state) => state.initialLoading);
  const error = useSidebarNavigationStore((state) => state.error);
  const refreshError = useSidebarNavigationStore((state) => state.refreshError);
  const hasMoreProjects = useSidebarNavigationStore((state) => state.hasMoreProjects);
  const refreshing = useSidebarNavigationStore((state) => state.refreshing);
  const searchMatches = useSidebarNavigationStore((state) => state.searchMatches);
  const searchLoading = useSidebarNavigationStore((state) => state.searchLoading);
  const searchError = useSidebarNavigationStore((state) => state.searchError);
  const searchHasMore = useSidebarNavigationStore((state) => state.searchHasMore);
  const load = useSidebarNavigationStore((state) => state.load);
  const loadMoreProjects = useSidebarNavigationStore((state) => state.loadMoreProjects);
  const search = useSidebarNavigationStore((state) => state.search);
  const clearSearch = useSidebarNavigationStore((state) => state.clearSearch);
  const showMoreChats = useSidebarNavigationStore((state) => state.showMoreChats);
  const showFewerChats = useSidebarNavigationStore((state) => state.showFewerChats);
  const renameProject = useSidebarNavigationStore((state) => state.renameProject);
  const renameChat = useSidebarNavigationStore((state) => state.renameChat);
  const expandedHistoryProjectIds = useSidebarNavigationStore((state) => state.expandedHistoryProjectIds);
  const projectPaging = useSidebarNavigationStore((state) => state.projectPaging);
  const readAt = useInboxReadStore((state) => state.readAt);
  const markRead = useInboxReadStore((state) => state.markRead);
  const markReadEverywhere = useInboxReadStore((state) => state.markReadEverywhere);
  const markUnread = useInboxReadStore((state) => state.markUnread);
  const toggleFavorite = useProjectFavoritesStore((state) => state.toggleFavorite);
  const reconcileVisibleProjects = useProjectFavoritesStore((state) => state.reconcileVisibleProjects);
  const favoriteProjectIds = useProjectFavoritesStore((state) => state.favoriteProjectIds);
  const orderedProjects = useMemo(
    () => orderProjectsByFavorites(projects, new Set(favoriteProjectIds)),
    [favoriteProjectIds, projects],
  );
  const activeProjectId = useMemo(
    () => (activeTaskId ? resolvedActiveProjectId : routeActiveProjectId),
    [activeTaskId, resolvedActiveProjectId, routeActiveProjectId],
  );
  const tasks = useTaskStore((state) => state.tasks);
  const { isMobile, isTabletDrawer, closeMobileWhenNavigated } = useSidebar();
  const [projectsCollapsed, setProjectsCollapsedState] = useState(readProjectsCollapsed);
  const [recentsCollapsed, setRecentsCollapsedState] = useState(readRecentsCollapsed);
  const [railPreferences, setRailPreferences] = useState(readStoredProjectRailPreferences);
  const [archivedChatIds, setArchivedChatIds] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [showSlowLoadingCopy, setShowSlowLoadingCopy] = useState(false);
  const readReceiptHeartbeatRef = useRef<Record<string, ReadReceiptHeartbeatStamp>>({});
  const recentTasks = useMemo(
    () => selectRecentRailTasks(tasks, archivedChatIds, currentUserId),
    [archivedChatIds, tasks, currentUserId],
  );

  // The rail shows the user's own newest chats. The shell refresh reads the
  // team's newest, which for a quiet member of a busy team may hold none of
  // theirs, so the rail asks for exactly its own rows once per signed-in user.
  // Later activity reaches it through the shell, poll and project refreshes.
  useEffect(() => {
    if (!currentUserId) return;
    void useTaskStore
      .getState()
      .fetchOwnRecentTasks(currentUserId, SIDEBAR_RECENT_CHAT_LIMIT)
      .catch(() => {
        /* transient — the rail keeps the cached rows */
      });
  }, [currentUserId]);

  // The legacy migration runs once at mount; reading the projection args from a
  // ref keeps them out of that effect's dependency list.
  const sidebarLoadArgsRef = useRef<{
    expandedProjectIds: string[];
    activeProjectId: string | null;
    activeTaskId: string | null;
  }>({ expandedProjectIds: [], activeProjectId: null, activeTaskId: null });

  useEffect(() => {
    const legacy = readLegacyArchivedChatIds().filter((id) => !legacyMigrationAttempted.has(id));
    if (legacy.length === 0) return;
    // Archiving is idempotent, but a remount must not fire a second wave for ids
    // whose first POST is still in flight.
    for (const id of legacy) legacyMigrationAttempted.add(id);
    setArchivedChatIds((current) => {
      const next = new Set(current);
      for (const id of legacy) next.add(id);
      return next;
    });
    void Promise.allSettled(legacy.map((id) => archiveTaskApi(id))).then(async (results) => {
      const failed = legacy.filter((_, index) => results[index]?.status === "rejected");
      for (const id of legacy) {
        if (failed.includes(id)) {
          // Stays in storage for the next load, and becomes retryable again.
          legacyMigrationAttempted.delete(id);
          continue;
        }
        forgetLegacyArchivedChatId(id);
        useTaskStore.getState().removeTaskLocally(id);
      }
      announceHomeBoardStale();
      // Refresh before releasing the suppression, so the sidebar is already
      // showing the server-filtered list. Every id then leaves the set: the
      // migrated ones are hidden by the server from here on, and the failed
      // ones are parked in the legacy key for the next attempt. Keeping a
      // migrated id suppressed would hide that chat in this browser forever,
      // even after another device unarchived it.
      await useSidebarNavigationStore
        .getState()
        .load(sidebarLoadArgsRef.current, "refresh")
        .catch(() => {});
      setArchivedChatIds((current) => {
        const next = new Set(current);
        for (const id of legacy) next.delete(id);
        return next;
      });
    });
  }, []);

  useEffect(() => {
    if (!initialLoading) {
      setShowSlowLoadingCopy(false);
      return;
    }
    const timer = window.setTimeout(() => setShowSlowLoadingCopy(true), 800);
    return () => window.clearTimeout(timer);
  }, [initialLoading]);

  const expansion: RailProjectExpansionState = useMemo(
    () => ({
      expandedProjectIds: new Set(railPreferences.expandedProjectIds),
      collapsedProjectIds: new Set(railPreferences.collapsedProjectIds),
    }),
    [railPreferences],
  );
  const expandedProjectIds = useMemo(() => {
    const visibleExpanded = projects
      .filter((project) =>
        isRailProjectExpanded({
          projectId: project.id,
          active: project.id === activeProjectId,
          hasQuery: query.trim().length > 0,
          expansion,
        }),
      )
      .map((project) => project.id);
    return selectVisibleExpandedProjectIds(projects, visibleExpanded, activeProjectId);
  }, [activeProjectId, expansion, projects, query]);
  const expandedProjectSignature = expandedProjectIds.join(",");
  sidebarLoadArgsRef.current = { expandedProjectIds, activeProjectId, activeTaskId };

  // biome-ignore lint/correctness/useExhaustiveDependencies: project depth selects hydration vs refresh, but a completed reconciliation must not trigger another request by itself.
  useEffect(() => {
    void load({ expandedProjectIds, activeProjectId, activeTaskId }, projects.length === 0 ? "initial" : "refresh");
  }, [activeProjectId, activeTaskId, expandedProjectSignature, load]);

  useEffect(() => {
    if (projects.length === 0) return;
    void reconcileVisibleProjects(projects);
  }, [projects, reconcileVisibleProjects]);

  // Keep the open chat marked read while its route is active. Activity can
  // advance independently in the sidebar projection and the task-list poll.
  useEffect(() => {
    if (!activeTaskId) return;
    const activeChat = projects.flatMap((project) => project.chats).find((chat) => chat.id === activeTaskId);
    const activeTask = tasks.find((task) => task.id === activeTaskId);
    if (!activeChat && !activeTask) return;
    const latestKnown = newestActivityIso(activeChat?.activityAt, activeTask?.lastActivityAt, activeTask?.createdAt);
    markRead(activeTaskId, latestKnown);
    if (!latestKnown) return;
    const sendServerReceipt = () => {
      if (document.visibilityState !== "visible") return;
      const nowMs = Date.now();
      const shouldSend = shouldSendReadReceipt(readReceiptHeartbeatRef.current[activeTaskId], latestKnown, nowMs);
      if (!shouldSend) return;
      readReceiptHeartbeatRef.current[activeTaskId] = { activityAt: latestKnown, sentAtMs: nowMs };
      // Through the store, so this write shares the per-task queue: a POST sent
      // straight to the API could land after a mark-unread DELETE and quietly
      // restore the receipt on the user's other devices.
      markReadEverywhere(activeTaskId, latestKnown);
    };
    sendServerReceipt();
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") sendServerReceipt();
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [activeTaskId, markRead, markReadEverywhere, projects, tasks]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the stable id signature keeps fresh project objects from restarting the polling interval.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void load({ expandedProjectIds, activeProjectId, activeTaskId }, "refresh");
      }
    }, READ_RECEIPT_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [activeProjectId, activeTaskId, expandedProjectSignature, load]);

  // Coming back to the app shows chats renamed or updated meanwhile now, not at the next poll.
  useEffect(() => subscribeAppForeground(() => void load(sidebarLoadArgsRef.current, "refresh")), [load]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      clearSearch();
      return;
    }
    const timer = window.setTimeout(() => void search(trimmed), 200);
    return () => window.clearTimeout(timer);
  }, [clearSearch, query, search]);

  useEffect(() => {
    const refreshPreferences = () => setRailPreferences(readStoredProjectRailPreferences());
    window.addEventListener(PROJECT_RAIL_PREFERENCES_CHANGED_EVENT, refreshPreferences);
    window.addEventListener("storage", refreshPreferences);
    return () => {
      window.removeEventListener(PROJECT_RAIL_PREFERENCES_CHANGED_EVENT, refreshPreferences);
      window.removeEventListener("storage", refreshPreferences);
    };
  }, []);

  const updatePreferences = (updater: (current: ProjectRailPreferences) => ProjectRailPreferences) => {
    const next = updater(railPreferences);
    persistStoredProjectRailPreferences(next);
    setRailPreferences(next);
  };
  const setProjectsCollapsed = (collapsed: boolean) => {
    persistProjectsCollapsed(collapsed);
    setProjectsCollapsedState(collapsed);
  };
  const setRecentsCollapsed = (collapsed: boolean) => {
    persistRecentsCollapsed(collapsed);
    setRecentsCollapsedState(collapsed);
  };
  // The phone sheet and the tablet drawer both cover the page being opened.
  const completeNavigation = () => {
    if (isMobile || isTabletDrawer) closeMobileWhenNavigated();
    focusDestination();
  };
  const navigate = (callback: () => void) => {
    callback();
    completeNavigation();
  };
  const expandAndSelectProject = (projectId: string) => {
    const nextExpansion = expandRailProject(expansion, projectId);
    const next = {
      ...railPreferences,
      expandedProjectIds: [...nextExpansion.expandedProjectIds],
      collapsedProjectIds: [...nextExpansion.collapsedProjectIds],
    };
    persistStoredProjectRailPreferences(next);
    setRailPreferences(next);
    navigate(() => props.onSelectProject(projectId));
  };
  const toggleProject = (projectId: string, currentlyExpanded: boolean) => {
    updatePreferences((current) => {
      const next = toggleRailProjectExpansion(
        {
          expandedProjectIds: new Set(current.expandedProjectIds),
          collapsedProjectIds: new Set(current.collapsedProjectIds),
        },
        projectId,
        currentlyExpanded,
      );
      const preferences = {
        ...current,
        expandedProjectIds: [...next.expandedProjectIds],
        collapsedProjectIds: [...next.collapsedProjectIds],
      };
      return preferences;
    });
  };
  // Every arriving projection bumps this counter; it is how the suppression
  // knows a list has been rebuilt since the archive was confirmed, rather than
  // guessing from a rail that may simply be collapsed.
  const projectionRevisionRef = useRef(0);
  const [projectionRevision, setProjectionRevision] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the projection identity only
  useEffect(() => {
    projectionRevisionRef.current += 1;
    setProjectionRevision(projectionRevisionRef.current);
  }, [projects]);

  const pendingArchivesRef = useRef(new Map<string, PendingArchivedChat>());

  useEffect(() => {
    const settled = selectSettledArchivedChatIds(pendingArchivesRef.current, projectionRevision);
    if (settled.length === 0) return;
    for (const id of settled) pendingArchivesRef.current.delete(id);
    setArchivedChatIds((current) => {
      const next = new Set(current);
      for (const id of settled) next.delete(id);
      return next;
    });
  }, [projectionRevision]);

  const releaseChatSuppression = (chatId: string) => {
    pendingArchivesRef.current.delete(chatId);
    setArchivedChatIds((current) => {
      if (!current.has(chatId)) return current;
      const next = new Set(current);
      next.delete(chatId);
      return next;
    });
  };

  const archiveChat = (chatId: string, chatTitle?: string) => {
    const undoSnapshot = snapshotTaskForUndo(chatId);
    const restore = () => {
      void unarchiveTaskApi(chatId)
        .then(async () => {
          // Recents gets the row back locally; re-reading the chat list for one
          // row is what made archive/undo cost a full list query each.
          restoreUnarchivedTask(undoSnapshot);
          // A person's task also comes back to My tasks: an open board re-reads.
          announceHomeBoardStale();
          // The project rail reads the sidebar projection, which still has the
          // chat filtered out.
          await load({ expandedProjectIds, activeProjectId, activeTaskId }, "refresh").catch(() => {});
          releaseChatSuppression(chatId);
        })
        .catch(() => toast.error("Couldn't bring that chat back."));
    };
    setArchivedChatIds((current) => new Set(current).add(chatId));
    pendingArchivesRef.current.set(chatId, { confirmed: false, confirmedAtRevision: projectionRevisionRef.current });
    // The row leaves the shared task list straight away and stays out until the
    // request settles: the 15s poll would otherwise reinstate a chat the server
    // has not stamped yet.
    useTaskStore.getState().beginTaskRemoval(chatId);
    void archiveTaskApi(chatId)
      .then(() => {
        // Committing keeps the row out with no list re-read: the removal stays
        // dated and tombstoned, so a `/tasks` response that left before the
        // archive committed still cannot put the row back.
        useTaskStore.getState().endTaskRemoval(chatId, true);
        // A person's task also left My tasks (and the Marketplace when linked): an open board re-reads.
        announceHomeBoardStale();
        // Confirmed on the server. The suppression now waits for one projection
        // built after this moment — a response already in flight cannot count.
        pendingArchivesRef.current.set(chatId, {
          confirmed: true,
          confirmedAtRevision: projectionRevisionRef.current,
        });
        void load({ expandedProjectIds, activeProjectId, activeTaskId }, "refresh").catch(() => {});
        toast.success(chatTitle ? `Archived “${displayPaths(chatTitle)}”` : "Chat archived", {
          action: { label: "Undo", onClick: restore },
        });
      })
      .catch(() => {
        useTaskStore.getState().endTaskRemoval(chatId);
        setArchivedChatIds((current) => {
          const next = new Set(current);
          next.delete(chatId);
          return next;
        });
        // A failed request may still have committed on the server; the shell's
        // one-page refresh settles that (failures only, never the happy path).
        void useTaskStore
          .getState()
          .fetchTasks()
          .catch(() => {});
        toast.error("Couldn't archive this chat. Try again.");
      });
  };
  const deleteProject = async (projectId: string) => {
    const viewAtStart = sidebarLoadArgsRef.current;
    await useProjectStore.getState().deleteProject(projectId);
    // The DELETE can take a while, and the user may open another project or
    // chat meanwhile, so the view is read again once it settles: only a view
    // still on the deleted project leaves for Projects. The deletion itself
    // clears a stored active project, so `null` still means that same view.
    const view = sidebarLoadArgsRef.current;
    const stillOnDeletedProject =
      viewAtStart.activeProjectId === projectId &&
      view.activeTaskId === viewAtStart.activeTaskId &&
      (view.activeProjectId === projectId || view.activeProjectId === null);
    if (stillOnDeletedProject) navigate(props.onOpenProjects);
    await load(
      {
        expandedProjectIds: view.expandedProjectIds.filter((id) => id !== projectId),
        activeProjectId: view.activeProjectId === projectId ? null : view.activeProjectId,
        activeTaskId: stillOnDeletedProject ? null : view.activeTaskId,
      },
      "refresh",
    );
  };

  return {
    activeProjectId,
    activeTaskId,
    query,
    setQuery,
    clearQuery,
    isImpersonating,
    impersonatorEmail: impersonator?.email ?? null,
    impersonationError,
    stopImpersonating,
    projects,
    initialLoading,
    error,
    refreshError,
    hasMoreProjects,
    refreshing,
    searchMatches,
    searchLoading,
    searchError,
    searchHasMore,
    load,
    loadMoreProjects,
    search,
    showMoreChats,
    showFewerChats,
    renameProject,
    deleteProject,
    renameChat,
    expandedHistoryProjectIds,
    projectPaging,
    readAt,
    markRead,
    markUnread,
    toggleFavorite,
    favoriteProjectIds,
    orderedProjects,
    recentTasks,
    recentsCollapsed,
    setRecentsCollapsed,
    renameRecentTask: renameTaskTitle,
    projectsCollapsed,
    setProjectsCollapsed,
    archivedChatIds,
    showSlowLoadingCopy,
    expansion,
    expandedProjectIds,
    completeNavigation,
    navigate,
    expandAndSelectProject,
    toggleProject,
    archiveChat,
  };
}
