import { HugeiconsIcon } from "@hugeicons/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { ChatKind } from "@/api/chat-v1-types";
import { getTeamMembers, type TeamMember } from "@/api/teams";
import { useRecentsListState } from "@/components/chats/use-recents-list-state";
import { FilterHorizontalIcon, Tick02Icon } from "@/components/maia/hugeicons";
import { keepSectionState } from "@/components/nav/keep-section";
import { hasChatsHomeMarker } from "@/components/nav/sections";
import { NewTaskStarterChips } from "@/components/new-task/new-task-starter-chips";
import { AGENT_STARTERS } from "@/components/new-task/new-task-suggestions";
import { FloatingNewChatComposer } from "@/components/project/floating-new-chat-composer";
import { GenerationRow } from "@/components/project/GenerationRow";
import { MixedRecents, RecentsWireMarkers } from "@/components/project/people-recents";
import { RecentsActionsMenu } from "@/components/project/recents/RecentsActionsMenu";
import { RecentsLoadMore, RecentsSearchingOlder } from "@/components/project/recents/RecentsPagination";
import { RecentsSearchInput } from "@/components/project/recents/RecentsSearchInput";
import { RecentsWidgets } from "@/components/project/recents/RecentsWidgets";
import { useRecentsOverview } from "@/components/project/recents/use-recents-overview";
import { MobileChatPeek } from "@/components/project/recents-mobile/MobileChatPeek";
import { MobileGenerationRow } from "@/components/project/recents-mobile/MobileGenerationRow";
import { MobileRecentsHeader, useMobileRecentsTab } from "@/components/project/recents-mobile/MobileRecentsTabs";
import { MobileRenameChatSheet } from "@/components/project/recents-mobile/MobileRenameChatSheet";
import { useMobileChatRowActions } from "@/components/project/recents-mobile/use-mobile-chat-row-actions";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import type { TaskResponsibility } from "@/components/project/responsibility-segmented-control";
import { isChatRunning } from "@/components/project/sidebar-navigation-helpers";
import { PHONE_COVER_LANDSCAPE_DOCK_GUTTER_CLASS } from "@/components/prompt/composer-mobile/use-mobile-composer-dock";
import { NeedsYouSection } from "@/components/recents/NeedsYouSection";
import { needsYouRowsFor } from "@/components/recents/needs-you-model";
import { useNeedsYou } from "@/components/recents/use-needs-you";
import { PhoneDockScrim } from "@/components/shell/phone-dock-scrim";
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
  Input,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StyleScope,
  Table,
  TableBody,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { useAppUpdateAutoReloadScope } from "@/hooks/use-app-update-safety";
import { useDashboardScrollRestoration } from "@/hooks/use-dashboard-scroll-restoration";
import { useNewChatArrival } from "@/hooks/use-new-chat-arrival";
import { useRecentsLoadMore } from "@/hooks/use-recents-load-more";
import { useRecentsTaskPages } from "@/hooks/use-recents-task-pages";
import { assignedTaskRowLead } from "@/lib/assigned-task";
import { useHumanMatchEnabled } from "@/lib/human-match";
import type { TaskListMutation } from "@/lib/merge-task-list";
import { buildNewTaskGreeting } from "@/lib/new-task-greeting";
import { fillAndFocusNewTaskPrompt } from "@/lib/new-task-prompt-events";
import { buildRecentsTeamFilterMembers, type RecentsFilterMember } from "@/lib/recents-filter";
import { filterUnreadChats, recentsChatState } from "@/lib/recents-read-state";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { TABLET_TOUCH_ICON_BUTTON } from "@/lib/tablet-touch";
import { buildTaskArtifactPreview, type TaskArtifactPreview } from "@/lib/task-artifact-preview";
import { useAuthStore } from "@/stores/auth-store";
import { isTaskUnread, useInboxReadStore } from "@/stores/inbox-read-store";
import { type Task, useTaskStore } from "@/stores/task-store";

const ALL_KEY = "__all__" as const;
const MINE_KEY = "__mine__" as const;
/** Rows the stagger animation covers before it stops being worth the delay. */
const RECENTS_STAGGER_ROWS = 8;

// Stable empty defaults: an inline `?? []` / `?? {}` allocates a new reference
// every render, which defeats the store's equality check and re-renders forever.
const EMPTY_TASKS: Task[] = [];
const EMPTY_FLAGS: Record<string, boolean> = {};
const EMPTY_MUTATIONS: Record<string, TaskListMutation> = {};

/** Mirrors the shape `useDashboardScrollRestoration` persists for this route. */
interface SavedRecentsScroll {
  scrollTop: number;
  cardId: string | null;
}

/**
 * Peek at the position restoration will aim for, so the page can wait until the
 * target row is actually loaded. Restoration itself still owns writing it.
 */
function readSavedRecentsScroll(): SavedRecentsScroll | null {
  try {
    const raw = window.sessionStorage.getItem("somic.dashboard.scroll./recents");
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SavedRecentsScroll;
    if (typeof parsed?.scrollTop !== "number") return null;
    return { scrollTop: parsed.scrollTop, cardId: parsed.cardId ?? null };
  } catch {
    return null;
  }
}
const RECENTS_SKELETON_KEYS = ["one", "two", "three", "four", "five", "six"] as const;

type FilterValue = typeof ALL_KEY | typeof MINE_KEY | string;

function readStoredFilter(): FilterValue {
  try {
    return window.localStorage.getItem(STORAGE_KEYS.recentsFilter) || ALL_KEY;
  } catch {
    return ALL_KEY;
  }
}

function readStoredSearch(): string {
  try {
    return window.sessionStorage.getItem(STORAGE_KEYS.recentsSearch) ?? "";
  } catch {
    return "";
  }
}

function storeSearch(value: string): void {
  try {
    if (value) window.sessionStorage.setItem(STORAGE_KEYS.recentsSearch, value);
    else window.sessionStorage.removeItem(STORAGE_KEYS.recentsSearch);
  } catch {
    // Storage is a convenience here: the search still runs, it just won't survive a reload.
  }
}

/** Recents renders in Maia (preset bbVKEbb); its menus and dialogs follow through the scope. */
export function RecentsPage() {
  return (
    <StyleScope style="maia">
      <RecentsPageContent />
    </StyleScope>
  );
}

function RecentsPageContent() {
  const needsYou = useNeedsYou();
  // Only the chats the Needs you block above the list actually draws leave the list: unread DMs and groups stay in it.
  const needsYouChatIds = useMemo(
    () => new Set(needsYouRowsFor(needsYou.rows, "tasks").map((row) => row.chat.id)),
    [needsYou.rows],
  );
  useAppUpdateAutoReloadScope();
  const navigate = useNavigate();
  const scrollRootRef = useRef<HTMLDivElement>(null);
  const currentUser = useAuthStore((s) => s.user);
  // Mirrors the desktop composer's Agent/Human switch, so the starter ideas match the mode.
  const [composerMode, setComposerMode] = useState<TaskResponsibility>("agent");
  const [teamHumanAvailable, setTeamHumanAvailable] = useState(false);
  const humanMatchEnabled = useHumanMatchEnabled();
  const greeting = useMemo(() => buildNewTaskGreeting(currentUser?.name, new Date()), [currentUser?.name]);
  const [filter, setFilter] = useState<FilterValue>(() => readStoredFilter());
  const creatorId = filter === MINE_KEY ? (currentUser?.id ?? null) : filter === ALL_KEY ? null : filter;
  // Committed by RecentsSearchInput: already trimmed, debounced, and at least two characters or empty.
  const [search, setSearch] = useState(() => readStoredSearch());
  const {
    pageTasks,
    loading,
    loadingMore,
    error,
    hasMore,
    loadMore,
    retry: retryPage,
  } = useRecentsTaskPages(creatorId, search);
  const overview = useRecentsOverview(currentUser?.id ?? null);
  // Live overlay only. Order and membership come from `pageTasks`; these carry
  // the SSE/optimistic state the store owns for the same ids.
  const storeTasks = useTaskStore((s) => s.tasks) ?? EMPTY_TASKS;
  const pendingRemovalIds = useTaskStore((s) => s.pendingRemovalIds) ?? EMPTY_FLAGS;
  const taskListMutations = useTaskStore((s) => s.taskListMutations) ?? EMPTY_MUTATIONS;
  const [teamMembers, setTeamMembers] = useState<TeamMember[]>([]);
  const [teamMembersLoaded, setTeamMembersLoaded] = useState(false);
  const [staggerSentinel, setStaggerSentinel] = useState(0);
  // Opened from Chats (its URL carries the marker, so a new tab or a reload keeps it), the page lists the people chats
  // beside the agent chats; from Tasks, only the agent chats.
  const chatsRecents = hasChatsHomeMarker(useLocation().search);
  const mobileViewport = useMobileViewport();
  const readAt = useInboxReadStore((state) => state.readAt);
  const [renameTarget, setRenameTarget] = useState<{ id: string; title: string } | null>(null);
  const [peekTarget, setPeekTarget] = useState<{
    preview: TaskArtifactPreview;
    kind?: ChatKind | undefined;
    subtitle: string | null;
    activityAt: string | null;
    unread: boolean;
  } | null>(null);
  const { archiveChat, toggleRead, renameChat, readOnOpen } = useMobileChatRowActions();
  // A window widened past the phone breakpoint has the desktop rows back, so a
  // peek held open from a mobile row no longer has anything behind it.
  useEffect(() => {
    if (!mobileViewport) setPeekTarget(null);
  }, [mobileViewport]);
  useEffect(() => {
    try {
      window.sessionStorage.setItem(STORAGE_KEYS.lastDashboard, "/recents");
    } catch {
      // sessionStorage unavailable (private mode, quota) — back button falls back to /recents.
    }
  }, []);
  useEffect(() => {
    let cancelled = false;
    getTeamMembers()
      .then((res) => {
        if (!cancelled) {
          setTeamMembers(res.members);
          setTeamMembersLoaded(true);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setTeamMembers([]);
          setTeamMembersLoaded(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const scrollToTop = useCallback(() => {
    scrollRootRef.current?.scrollTo({ top: 0 });
  }, []);
  const newChatArrived = useNewChatArrival({
    scrollToTop,
    disabled: mobileViewport,
    launcherDestination: !chatsRecents,
  });
  const updateFilter = useCallback(
    (next: FilterValue) => {
      scrollToTop();
      setFilter(next);
      setStaggerSentinel((n) => n + 1);
      try {
        window.localStorage.setItem(STORAGE_KEYS.recentsFilter, next);
      } catch {
        return;
      }
    },
    [scrollToTop],
  );

  const updateSearch = useCallback(
    (next: string) => {
      scrollToTop();
      storeSearch(next);
      setSearch(next);
      setStaggerSentinel((n) => n + 1);
    },
    [scrollToTop],
  );

  // The roster still needs the whole cache: derived from one 24-row page it would
  // forget teammates and the effect below would silently drop the user's filter.
  const teamFilterMembers = useMemo(
    () => buildRecentsTeamFilterMembers({ currentUserId: currentUser?.id, members: teamMembers, tasks: storeTasks }),
    [currentUser?.id, storeTasks, teamMembers],
  );
  const avatarUrlByUserId = useMemo(() => {
    const avatars = new Map(teamMembers.map((member) => [member.id, member.avatarUrl]));
    if (currentUser) avatars.set(currentUser.id, currentUser.avatarUrl);
    return avatars;
  }, [currentUser, teamMembers]);

  const storeTaskById = useMemo(() => new Map(storeTasks.map((task) => [task.id, task])), [storeTasks]);

  /**
   * The rendered rows: this page's own sequence, wearing the store's live state.
   *
   * Deliberately a filter+map over `pageTasks`, so the overlay can only
   * update or hide a row the page fetched — never append one from the shared
   * cache, which would reorder the paginated sequence.
   */
  const visibleTasks = useMemo(
    () =>
      pageTasks
        .filter((task) => !pendingRemovalIds[task.id] && taskListMutations[task.id]?.kind !== "delete")
        .map((task) => {
          const live = storeTaskById.get(task.id);
          const mutation = taskListMutations[task.id];
          const patch = mutation?.kind === "upsert" ? mutation.patch : undefined;
          if (!live && !patch) return task;
          return { ...task, ...(live ?? {}), ...(patch ?? {}) };
        }),
    [pageTasks, pendingRemovalIds, taskListMutations, storeTaskById],
  );

  const searchActive = search.length > 0;
  const savedScrollPosition = useMemo(() => readSavedRecentsScroll(), []);
  /**
   * Restoration fires once and never retries, so it must wait until the row it
   * is aiming for exists. With a saved card id that is exact; without one, fall
   * back to having scrolled far enough to cover the offset.
   */
  const restorationReady =
    !loading &&
    visibleTasks.length > 0 &&
    (savedScrollPosition === null ||
      (savedScrollPosition.cardId !== null
        ? visibleTasks.some((task) => task.id === savedScrollPosition.cardId) || !hasMore
        : !loadingMore));

  const { highlightedCardId, recordCardClick } = useDashboardScrollRestoration({
    storageKey: "/recents",
    scrollRef: scrollRootRef,
    ready: restorationReady,
    // A New chat arrival starts at the top; only Back to a Recents entry brings the saved position back.
    skip: newChatArrived,
  });
  const hasMoreTasks = hasMore;
  const [unreadOnly, setUnreadOnly] = useState(false);
  const setLoadMoreRef = useRecentsLoadMore({
    root: scrollRootRef,
    hasMore: hasMoreTasks,
    loadingMore,
    error,
    loadMore,
    rowCount: visibleTasks.length,
    manual: unreadOnly,
  });

  useEffect(() => {
    if (filter === ALL_KEY || filter === MINE_KEY) return;
    if (!teamMembersLoaded || loading) return;
    if (!teamFilterMembers.some((member) => member.id === filter)) updateFilter(ALL_KEY);
  }, [filter, loading, teamFilterMembers, teamMembersLoaded, updateFilter]);

  // Chats' Recents adds the people chats to the "All chats" list; a creator filter narrows it to that person's agent chats.
  const showPeople = chatsRecents && filter === ALL_KEY;
  const {
    loading: listLoading,
    peopleListed,
    listFailed,
    empty,
    moreToSearch,
    listReady,
    showPageErrorNotice,
    retry: retryList,
  } = useRecentsListState({
    showPeople,
    search,
    unreadOnly,
    hiddenIds: needsYouChatIds,
    tasks: { count: visibleTasks.length, loading, loadingMore, hasMore, error, retry: retryPage },
  });
  // A search is a hunt for one chat, and a user with no chats has nothing to
  // watch yet: neither needs the widgets between them and the list.
  // The Activity card waits for a real history: a handful of chats makes a near-empty year.
  const showWidgets = !searchActive && !empty && overview.enoughChats;
  // Phone: Chats first. Running chats already spin in the list, so the
  // Activity tab carries only the activity grid, and exists once there is some.
  const mobileActivityTab = showWidgets && overview.hasActivity;
  const [mobileTab, setMobileTab] = useMobileRecentsTab(mobileActivityTab);
  const updateUnreadOnly = useCallback(
    (next: boolean) => {
      scrollToTop();
      setUnreadOnly(next);
      setStaggerSentinel((n) => n + 1);
      // Picking a list filter is a return to the list.
      setMobileTab("chats");
    },
    [scrollToTop, setMobileTab],
  );
  const listedTasks = useMemo(
    () => filterUnreadChats(visibleTasks, readAt, unreadOnly),
    [visibleTasks, readAt, unreadOnly],
  );
  const listEmpty = listReady && unreadOnly && listedTasks.length === 0 && !peopleListed;

  return (
    <main
      ref={scrollRootRef}
      className="style-maia recents-mobile-gutters h-app-screen overflow-y-auto pt-[calc(var(--app-inset-top)+1rem)] pb-[calc(var(--app-inset-bottom)+14rem)] not-phone:px-10 not-phone:pt-[14px] not-phone:pb-10"
    >
      {mobileViewport ? <PhoneDockScrim /> : null}
      <MobileRecentsHeader
        // One search box mounted at a time: each keeps its own draft text.
        search={mobileViewport ? <RecentsSearchInput value={search} onCommit={updateSearch} /> : undefined}
        actions={
          mobileViewport ? (
            <RecentsActionsMenu
              tasks={visibleTasks}
              unreadOnly={unreadOnly}
              onUnreadOnlyChange={updateUnreadOnly}
              activity={
                mobileActivityTab
                  ? {
                      open: mobileTab === "activity",
                      onOpenChange: (next) => setMobileTab(next ? "activity" : "chats"),
                    }
                  : undefined
              }
              className="size-10! shadow-xs"
            />
          ) : null
        }
      />
      {/*
       * One composer, one slot, in both shells. Folding or unfolding a phone
       * flips `mobileViewport` mid-session; were the phone composer and the
       * desktop one separate branches, React would remount the composer there,
       * dropping its attachments (and aborting their uploads), its Agent/Human
       * mode and the picked project. So the desktop section is always rendered
       * and only collapses (`contents`) on a phone, where the composer docks
       * above the tab bar instead.
       */}
      {/* An iPhone Duo's inner screen held sideways (`tablet-compact-short`, ~626-669px tall) gets
          a tighter greeting block, so the chat list starts on the first screen instead of after two rows. */}
      <section
        aria-labelledby={mobileViewport ? undefined : "recents-greeting"}
        // Desktop is 896px wide so Maia's 36px toolbar fits on one row even with "Extra High" and a long model name.
        className={
          mobileViewport
            ? "contents"
            : "mx-auto flex w-full max-w-4xl flex-col items-center pt-16 pb-14 tablet-compact-short:pt-6 tablet-compact-short:pb-8"
        }
      >
        {mobileViewport ? null : (
          // Desktop opens the same way /new does: the greeting, your activity, the starters, then the prompt.
          <>
            <h1
              id="recents-greeting"
              className="mb-5 text-center font-heading text-3xl font-semibold leading-tight text-foreground sm:text-4xl tablet-compact-short:mb-4 tablet-compact-short:text-3xl"
            >
              {greeting}
            </h1>
            {showWidgets ? (
              <RecentsWidgets overview={overview} currentUserId={currentUser?.id ?? null} layout="row" />
            ) : null}
            {/* Agent ideas only: Human mode's task types and their pinning live on /new. */}
            {composerMode === "agent" || !humanMatchEnabled || !teamHumanAvailable ? (
              <NewTaskStarterChips
                items={AGENT_STARTERS}
                collapsible={false}
                surface="page"
                onPick={(starter) => fillAndFocusNewTaskPrompt(starter.prompt)}
              />
            ) : null}
          </>
        )}
        <FloatingNewChatComposer
          ariaLabel="Start a new chat"
          {...(mobileViewport
            ? {
                title: "Start a new chat",
                // 12px bottom inset + 56px shared nav + 12px gap; keep keyboard docking unchanged.
                className: cn(
                  "phone:left-[calc(var(--app-inset-left)+0.75rem)] phone:right-[calc(var(--app-inset-right)+0.75rem)]",
                  PHONE_COVER_LANDSCAPE_DOCK_GUTTER_CLASS,
                  "phone:[&:not([data-keyboard-open])]:bottom-[calc(var(--app-inset-bottom)+5rem)]",
                ),
                composerClassName: "phone:shadow-lg",
              }
            : { className: "w-full" })}
          onResponsibilityChange={setComposerMode}
          onTalentAvailabilityChange={setTeamHumanAvailable}
        />
      </section>
      {mobileViewport && mobileTab === "activity" && (
        <RecentsWidgets overview={overview} currentUserId={currentUser?.id ?? null} layout="stack" />
      )}

      {!(mobileViewport && mobileTab === "activity") && <NeedsYouSection zone="tasks" />}
      <section aria-labelledby="recents-heading" hidden={mobileViewport && mobileTab === "activity"}>
        <div className="mb-3 flex items-center justify-between gap-2 not-phone:hidden">
          <h2 className="truncate font-heading text-base font-semibold text-foreground">
            {recentsTitle(filter, teamFilterMembers)}
          </h2>
          <div className="flex shrink-0 items-center gap-2">
            <RecentsFilterDrawer value={filter} members={teamFilterMembers} onChange={updateFilter} />
          </div>
        </div>

        <div className="mb-5 hidden flex-wrap items-center gap-3 not-phone:flex">
          <h2 id="recents-heading" className="font-heading text-base font-semibold leading-7 text-foreground">
            {recentsTitle(filter, teamFilterMembers)}
          </h2>
          {!mobileViewport && (
            <RecentsSearchInput value={search} onCommit={updateSearch} className="min-w-48 flex-1 max-w-sm" />
          )}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <RecentsActionsMenu
              tasks={visibleTasks}
              unreadOnly={unreadOnly}
              onUnreadOnlyChange={updateUnreadOnly}
              className={TABLET_TOUCH_ICON_BUTTON}
            />
            <RecentsFilter value={filter} members={teamFilterMembers} onChange={updateFilter} />
          </div>
        </div>

        {listLoading && visibleTasks.length === 0 && !peopleListed && (
          <div className="keep-fade flex animate-in flex-col fade-in duration-200 ease-[var(--ease-out)] not-phone:rounded-lg not-phone:border">
            {RECENTS_SKELETON_KEYS.map((key) => (
              <div
                key={`recent-skeleton-${key}`}
                className="flex items-center gap-3 border-b py-4 last:border-b-0 not-phone:px-4 not-phone:py-3"
              >
                <Skeleton className="size-10 shrink-0 rounded-full!" />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <Skeleton className="h-4 w-1/2" />
                  <Skeleton className="h-3 w-3/4" />
                </div>
              </div>
            ))}
          </div>
        )}

        {moreToSearch && (
          <div ref={setLoadMoreRef}>
            <RecentsSearchingOlder loading={loadingMore} error={error} onLoadMore={loadMore} />
          </div>
        )}

        {listFailed && (
          <div className="flex flex-col items-center gap-3 py-6 text-center text-sm text-muted-foreground">
            <span>{searchActive ? "Couldn't search your chats." : "Couldn't load your chats."}</span>
            <Button type="button" size="sm" variant="outline" onClick={retryList}>
              Retry
            </Button>
          </div>
        )}

        {empty && searchActive && (
          // A search that found nothing is an answer, not a failure: one quiet line.
          <p className="keep-fade animate-in fade-in duration-300 ease-[var(--ease-out)] py-6 text-center text-sm text-muted-foreground">
            No chats match “{search}”. Try other words.
          </p>
        )}

        {empty && !searchActive && (
          <div className="keep-fade animate-in fade-in duration-300 ease-[var(--ease-out)] rounded-lg border border-dashed border-border bg-muted px-6 py-12 text-center">
            <p className="font-heading text-sm font-semibold text-foreground">
              {filter === ALL_KEY ? "No chats yet" : "No matches"}
            </p>
            <p className="mt-1 text-sm text-muted-foreground">
              {filter === ALL_KEY
                ? "Write a prompt above to start your first chat."
                : "Try a different filter or create something new."}
            </p>
          </div>
        )}

        {listReady && (
          <div className="overflow-hidden bg-card not-phone:rounded-2xl not-phone:ring-1 not-phone:ring-foreground/10">
            {listEmpty && (
              // Older pages may still hold unread chats: Load more stays below.
              <p className="py-6 text-center text-sm text-muted-foreground">No unread chats in the loaded list.</p>
            )}
            {mobileViewport ? (
              // No stagger fade on phone rows: iOS WebKit could leave a row
              // stuck at its opacity-0 start frame, a blank band in the list.
              <ul key={staggerSentinel} className="flex flex-col">
                <MixedRecents
                  people={showPeople}
                  excludeIds={needsYouChatIds}
                  items={listedTasks}
                  shape="mobile"
                  search={search}
                  unreadOnly={unreadOnly}
                  renderLegacy={(task, _index, chatRow) => {
                    const preview = buildTaskArtifactPreview(task);
                    return (
                      <MobileGenerationRow
                        key={task.id}
                        title={preview.title}
                        updatedAt={preview.updatedAt}
                        subtitle={task.creatorName}
                        externalOrigin={task.externalOrigin}
                        clientName={task.clientName}
                        assignedLead={assignedTaskRowLead(task, currentUser?.id ?? null)}
                        provider={task.provider}
                        running={isChatRunning({ sessionStatus: task.sessionStatus ?? null, status: task.status })}
                        unread={
                          chatRow
                            ? chatRow.unread && !chatRow.muted
                            : isTaskUnread(
                                {
                                  id: task.id,
                                  createdAt: task.createdAt,
                                  lastActivityAt: task.lastActivityAt ?? null,
                                  contentAt: task.contentAt ?? null,
                                },
                                readAt,
                              )
                        }
                        statusSlot={
                          chatRow && (chatRow.muted || chatRow.state === "needs_input") ? (
                            <RecentsWireMarkers row={chatRow} />
                          ) : undefined
                        }
                        highlighted={highlightedCardId === task.id}
                        onClick={() => {
                          recordCardClick(task.id);
                          // Opening a chat reads it, the same as opening it from
                          // the sidebar or the Inbox — otherwise this row keeps an
                          // unread dot for a chat the user just went into.
                          readOnOpen(task.id, task.lastActivityAt ?? task.createdAt);
                          navigate(`/tasks/${task.id}`, { viewTransition: true });
                        }}
                        lastMessage={task.lastMessage}
                        lastMessageRole={task.lastMessageRole}
                        lastMessageAuthorName={task.lastMessageAuthorName}
                        lastMessageAuthorAvatarUrl={task.lastMessageAuthorAvatarUrl}
                        swipeEnabled
                        onRename={() => setRenameTarget({ id: task.id, title: preview.title })}
                        onLongPress={() =>
                          setPeekTarget({
                            preview,
                            kind: chatRow?.kind,
                            subtitle: task.creatorName,
                            activityAt: task.lastActivityAt ?? task.createdAt,
                            unread: isTaskUnread(
                              {
                                id: task.id,
                                createdAt: task.createdAt,
                                lastActivityAt: task.lastActivityAt ?? null,
                                contentAt: task.contentAt ?? null,
                              },
                              readAt,
                            ),
                          })
                        }
                        onArchive={() => archiveChat(task.id, preview.title)}
                        onToggleRead={() =>
                          toggleRead(
                            task.id,
                            task.lastActivityAt ?? task.createdAt,
                            isTaskUnread(
                              {
                                id: task.id,
                                createdAt: task.createdAt,
                                lastActivityAt: task.lastActivityAt ?? null,
                                contentAt: task.contentAt ?? null,
                              },
                              readAt,
                            ),
                          )
                        }
                      />
                    );
                  }}
                />
              </ul>
            ) : (
              <Table className="table-fixed">
                <TableBody key={staggerSentinel}>
                  <MixedRecents
                    people={showPeople}
                    excludeIds={needsYouChatIds}
                    items={listedTasks}
                    shape="table"
                    search={search}
                    unreadOnly={unreadOnly}
                    renderLegacy={(task, index, chatRow) => {
                      const preview = buildTaskArtifactPreview(task);
                      const stagger = index < RECENTS_STAGGER_ROWS;
                      return (
                        <GenerationRow
                          key={task.id}
                          id={task.id}
                          title={preview.title}
                          updatedAt={preview.updatedAt}
                          subtitle={task.creatorName}
                          lastMessage={task.lastMessage}
                          lastMessageRole={task.lastMessageRole}
                          lastMessageAuthorName={task.lastMessageAuthorName}
                          lastMessageAuthorAvatarUrl={task.lastMessageAuthorAvatarUrl}
                          assignedLead={assignedTaskRowLead(task, currentUser?.id ?? null)}
                          externalOrigin={task.externalOrigin}
                          clientName={task.clientName}
                          avatarUrl={task.createdBy ? (avatarUrlByUserId.get(task.createdBy) ?? null) : null}
                          {...recentsChatState(task, readAt)}
                          actions={
                            chatRow && (chatRow.muted || chatRow.state === "needs_input") ? (
                              <RecentsWireMarkers row={chatRow} />
                            ) : undefined
                          }
                          unread={
                            chatRow
                              ? chatRow.unread && !chatRow.muted
                              : isTaskUnread(
                                  {
                                    id: task.id,
                                    createdAt: task.createdAt,
                                    lastActivityAt: task.lastActivityAt ?? null,
                                    contentAt: task.contentAt ?? null,
                                  },
                                  readAt,
                                )
                          }
                          highlighted={highlightedCardId === task.id}
                          className={cn(
                            stagger && "animate-in fade-in fill-mode-backwards duration-300 ease-[var(--ease-out)]",
                          )}
                          style={stagger ? { animationDelay: `${index * 40}ms` } : undefined}
                          onClick={() => {
                            recordCardClick(task.id);
                            // Opened from Chats, an agent chat keeps the reader in Chats.
                            navigate(
                              `/tasks/${task.id}`,
                              chatsRecents ? { state: keepSectionState("messages") } : undefined,
                            );
                          }}
                        />
                      );
                    }}
                  />
                </TableBody>
              </Table>
            )}
            {hasMoreTasks && (
              <div ref={setLoadMoreRef} className="px-4 py-3">
                <RecentsLoadMore loading={loadingMore} searching={searchActive} onLoadMore={loadMore} />
              </div>
            )}
            {showPageErrorNotice && <TruncatedCacheNotice onRetry={retryList} />}
          </div>
        )}
      </section>
      <MobileChatPeek
        preview={peekTarget?.preview ?? null}
        kind={peekTarget?.kind}
        subtitle={peekTarget?.subtitle}
        unread={peekTarget?.unread ?? false}
        onClose={() => setPeekTarget(null)}
        onOpenChat={() => {
          if (!peekTarget) return;
          recordCardClick(peekTarget.preview.taskId);
          // Opening from the peek reads the chat exactly like tapping its row —
          // otherwise the dot survives a chat the user just went into.
          useInboxReadStore.getState().markRead(peekTarget.preview.taskId, peekTarget.activityAt);
          navigate(`/tasks/${peekTarget.preview.taskId}`, { viewTransition: true });
        }}
        onRename={() => {
          if (peekTarget) setRenameTarget({ id: peekTarget.preview.taskId, title: peekTarget.preview.title });
        }}
        onToggleRead={() => {
          if (peekTarget) toggleRead(peekTarget.preview.taskId, peekTarget.activityAt, peekTarget.unread);
        }}
        onArchive={() => {
          if (peekTarget) archiveChat(peekTarget.preview.taskId, peekTarget.preview.title);
        }}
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
    </main>
  );
}

function TruncatedCacheNotice({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="mt-4 flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border bg-muted/40 px-4 py-3 text-center text-sm text-muted-foreground sm:flex-row sm:text-left">
      <span>Showing your most recent chats — couldn't refresh the full list.</span>
      <Button type="button" size="sm" variant="outline" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

function RecentsFilter({
  value,
  members,
  onChange,
}: {
  value: FilterValue;
  members: readonly RecentsFilterMember[];
  onChange: (next: FilterValue) => void;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label="Filter chats" className="min-w-44">
        <SelectValue placeholder="All chats">{labelFor(value, members)}</SelectValue>
      </SelectTrigger>
      <SelectContent position="popper" align="end" className="min-w-56">
        <SelectItem value={ALL_KEY}>All chats</SelectItem>
        <SelectItem value={MINE_KEY}>My chats</SelectItem>
        {members.length > 0 && (
          <SelectGroup>
            <SelectSeparator />
            <SelectLabel>Team</SelectLabel>
            {members.map((member) => (
              <SelectItem key={member.id} value={member.id}>
                {member.name}'s chats
              </SelectItem>
            ))}
          </SelectGroup>
        )}
      </SelectContent>
    </Select>
  );
}

function RecentsFilterDrawer({
  value,
  members,
  onChange,
}: {
  value: FilterValue;
  members: readonly RecentsFilterMember[];
  onChange: (next: FilterValue) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const showSearch = members.length > 8;
  const trimmedQuery = query.trim().toLowerCase();
  const visibleMembers =
    showSearch && trimmedQuery.length > 0
      ? members.filter((member) => member.name.toLowerCase().includes(trimmedQuery))
      : members;

  const select = (next: FilterValue) => {
    onChange(next);
    setOpen(false);
  };

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery("");
  };

  return (
    <Drawer direction="bottom" open={open} onOpenChange={handleOpenChange}>
      <DrawerTrigger asChild>
        <Button type="button" variant="outline" size="icon" aria-label="Filter chats" className="h-9! w-9!">
          <HugeiconsIcon icon={FilterHorizontalIcon} strokeWidth={2} className="size-4" />
        </Button>
      </DrawerTrigger>
      <DrawerContent className="max-h-[80dvh]">
        <DrawerHeader>
          <DrawerTitle>Filter</DrawerTitle>
        </DrawerHeader>
        {showSearch && (
          <div className="px-4 pb-2">
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search team members"
              aria-label="Search team members"
            />
          </div>
        )}
        <div className="flex flex-col gap-0.5 overflow-y-auto px-2 pb-[calc(var(--app-inset-bottom)+1rem)]">
          <FilterRow selected={value === ALL_KEY} label="All chats" onSelect={() => select(ALL_KEY)} />
          <FilterRow selected={value === MINE_KEY} label="My chats" onSelect={() => select(MINE_KEY)} />
          {visibleMembers.length > 0 && (
            <>
              <div className="px-3 pt-3 pb-1 text-xs font-medium text-muted-foreground">Team</div>
              {visibleMembers.map((member) => (
                <FilterRow
                  key={member.id}
                  selected={value === member.id}
                  label={`${member.name}'s chats`}
                  onSelect={() => select(member.id)}
                />
              ))}
            </>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  );
}

function FilterRow({ selected, label, onSelect }: { selected: boolean; label: string; onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "flex min-h-12 w-full items-center justify-between gap-3 rounded-md px-3 text-left text-sm text-foreground transition-colors hover:bg-muted",
        selected && "bg-muted",
      )}
    >
      <span className="truncate">{label}</span>
      {selected && <HugeiconsIcon icon={Tick02Icon} strokeWidth={2} className="size-4 shrink-0 text-foreground" />}
    </button>
  );
}

function labelFor(value: FilterValue, members: readonly RecentsFilterMember[]): string {
  if (value === ALL_KEY) return "All chats";
  if (value === MINE_KEY) return "My chats";
  const member = members.find((m) => m.id === value);
  return member ? `${member.name}'s chats` : "All chats";
}

function recentsTitle(value: FilterValue, members: readonly RecentsFilterMember[]): string {
  if (value === ALL_KEY) return "All chats";
  if (value === MINE_KEY) return "My chats";
  const member = members.find((m) => m.id === value);
  if (!member) return "All chats";
  const firstName = member.name.trim().split(/\s+/)[0] || member.name;
  return `${firstName}'s chats`;
}
