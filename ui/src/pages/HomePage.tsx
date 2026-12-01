import { Plus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { HomeColumn, HomeResponse, HomeTask } from "@/api/home";
import { HOME_COLUMN_LABELS, HOME_COLUMNS, homeColumnKey, markHumanTaskRead } from "@/api/home";
import { HomeBoard, showsHomeEmptyState } from "@/components/home/home-board";
import { HomeFilters, type HomeTaskFilter } from "@/components/home/home-filters";
import { HomeImportStatus, useHomeImport } from "@/components/home/home-import";
import { HOME_LIST_SCROLL, type HomeBoardView, HomeViewToggle } from "@/components/home/home-list-view";
import { HomeMobileFilters } from "@/components/home/home-mobile-filters";
import { allResultsTabAfterQuery, newestFirst } from "@/components/home/home-search";
import { HomeTaskArchiveProvider } from "@/components/home/home-task-archive-context";
import { useHomeTalentHolds } from "@/components/home/home-task-hold";
import {
  HOME_TASK_SOURCE_SWITCH,
  type HomeTaskSource,
  readHomeTaskSource,
  rememberHomeTaskSource,
} from "@/components/home/home-task-source";
import { useHome } from "@/components/home/use-home";
import { useHomeMoves } from "@/components/home/use-home-moves";
import { useSideBySideColumns } from "@/components/home/use-side-by-side-columns";
import { FinishTaskModal } from "@/components/human-task/finish-task-modal";
import { PlusSignIcon } from "@/components/maia/hugeicons";
import { ResponsibilitySegmentedControl } from "@/components/project/responsibility-segmented-control";
import { MOBILE_NAV_RESERVE_CLASS } from "@/components/prompt/composer-mobile/use-mobile-composer-dock";
import { Button, ToggleGroup, ToggleGroupItem } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import { StyleScope } from "@/components/ui/style-scope";
import { useArchiveHumanTask } from "@/hooks/use-archive-human-task";
import { openExternalUrl } from "@/lib/desktop-external-links";
import { displayPaths } from "@/lib/display-paths";
import { isMarketplaceTask } from "@/lib/home-task-moves";
import { newChatNavigation } from "@/lib/new-chat-destination";
import { TABLET_TOUCH_BUTTON } from "@/lib/tablet-touch";
import { useTabsStore } from "@/stores/tabs-store";

/** Desktop My Tasks opens in the Board; the List is one click on the view toggle. */
const HOME_DEFAULT_VIEW: HomeBoardView = "board";

const homeViewMemory = {
  query: "",
  projectId: "all",
  taskFilter: "all" as HomeTaskFilter,
  selectedColumn: "active" as HomeColumn,
  allResultsTab: false,
  scrollTop: 0,
  // Desktop: each Board column scrolls its own cards and the List view scrolls its groups, so each keeps its own offset.
  columnScrollTop: {} as Partial<Record<HomeScroller, number>>,
  taskId: null as string | null,
  // Desktop Board / List.
  view: HOME_DEFAULT_VIEW as HomeBoardView,
};

/**
 * A phone column tab: a quiet label on the muted pill track, a raised white pill when chosen. 36px tall
 * inside the track; the ::after reaches the track's edges for a 44px hit area.
 */
const HOME_TAB_CLASS =
  "relative h-9! min-w-0 after:absolute after:inset-x-0 after:-inset-y-1 after:content-[''] flex-1 gap-1.5 rounded-full! border-0! px-2! text-muted-foreground data-[state=on]:bg-background! data-[state=on]:font-semibold data-[state=on]:text-foreground data-[state=on]:shadow-xs";

export function resetHomeViewMemoryForTests(): void {
  homeViewMemory.query = "";
  homeViewMemory.projectId = "all";
  homeViewMemory.taskFilter = "all";
  homeViewMemory.selectedColumn = "active";
  homeViewMemory.allResultsTab = false;
  homeViewMemory.scrollTop = 0;
  homeViewMemory.columnScrollTop = {};
  homeViewMemory.taskId = null;
  homeViewMemory.view = HOME_DEFAULT_VIEW;
}

type HomeScroller = HomeColumn | typeof HOME_LIST_SCROLL;
const HOME_SCROLLERS: readonly HomeScroller[] = [...HOME_COLUMNS, HOME_LIST_SCROLL];

function columnScroller(column: HomeScroller): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-column-scroll="${column}"]`);
}

/** Scroll each mounted desktop scroller (Board columns or the List) back to its remembered offset. */
function restoreColumnScroll(): void {
  for (const column of HOME_SCROLLERS) {
    const scroller = columnScroller(column);
    if (scroller) scroller.scrollTop = homeViewMemory.columnScrollTop[column] ?? 0;
  }
}

function allTasks(columns: HomeResponse["columns"]): HomeTask[] {
  return HOME_COLUMNS.flatMap((column) => columns[homeColumnKey(column)].items);
}

/** My Tasks renders in Maia (preset bbVKEbb), like Recents; its menus, sheets and dialogs follow through the scope. */
export function HomePage() {
  return (
    <StyleScope style="maia">
      <HomePageContent />
    </StyleScope>
  );
}

function HomePageContent() {
  const navigate = useNavigate();
  const openTab = useTabsStore((state) => state.openTab);
  // Read once at mount, so a refresh comes back to the last choice (Human on a first visit).
  const [source, setSource] = useState<HomeTaskSource>(readHomeTaskSource);
  const home = useHome(source);
  const moves = useHomeMoves(home);
  const talentHolds = useHomeTalentHolds(home.columns, moves.moveOptions);
  const importFlow = useHomeImport(home.refresh);
  const { archive: archiveTask } = useArchiveHumanTask({
    onArchiving: home.removeTask,
    // The removed card shifted every later offset in its column; a fresh read keeps Load more exact.
    onArchived: () => void home.refresh(),
    onRestore: () => void home.refresh(),
  });
  // Stable, so the provider does not re-render every card menu on each board render.
  const archiveCard = useCallback((task: HomeTask) => archiveTask({ id: task.id, title: task.title }), [archiveTask]);
  const [query, setQuery] = useState(homeViewMemory.query);
  const [projectId, setProjectId] = useState(homeViewMemory.projectId);
  const [taskFilter, setTaskFilter] = useState<HomeTaskFilter>(homeViewMemory.taskFilter);
  const [view, setView] = useState<HomeBoardView>(homeViewMemory.view);
  const [selectedColumn, setSelectedColumn] = useState<HomeColumn>(homeViewMemory.selectedColumn);
  // Phone only: while searching, an "All" tab lists every match in one place instead of three panes.
  const [allResultsTab, setAllResultsTab] = useState(homeViewMemory.allResultsTab);
  const sideBySide = useSideBySideColumns();
  const [readOverrides, setReadOverrides] = useState<Record<string, boolean>>({});
  const [movementAnnouncement, setMovementAnnouncement] = useState("");
  const previousColumnsRef = useRef<Record<string, HomeColumn>>({});
  const scrollViewportRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    homeViewMemory.query = query;
    homeViewMemory.projectId = projectId;
    homeViewMemory.taskFilter = taskFilter;
    homeViewMemory.selectedColumn = selectedColumn;
    homeViewMemory.allResultsTab = allResultsTab;
  }, [allResultsTab, projectId, query, selectedColumn, taskFilter]);

  // Put the board back where the person left it, once its cards are there to scroll to: on a cold
  // return the first page is still loading at mount, and a column with no cards has nothing to scroll.
  const restoredRef = useRef(false);
  useEffect(() => {
    if (home.initialLoading || restoredRef.current) return;
    restoredRef.current = true;
    const viewport = scrollViewportRef.current;
    if (viewport) viewport.scrollTop = homeViewMemory.scrollTop;
    const id = homeViewMemory.taskId;
    const frame = requestAnimationFrame(() => {
      // A frame later, so the columns have their final heights before they scroll.
      restoreColumnScroll();
      if (!id) return;
      const card = [...document.querySelectorAll<HTMLElement>("[data-task-id]")].find(
        (candidate) => candidate.dataset.taskId === id,
      );
      card?.querySelector<HTMLElement>("[data-task-link]")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [home.initialLoading]);

  // Switching Board / List, or crossing the side-by-side width, mounts fresh scrollers at the top: put the
  // view being shown back where it was left, so a later return from a task lands where the person sees.
  const shownLayout = `${sideBySide}:${view}`;
  const shownLayoutRef = useRef(shownLayout);
  useEffect(() => {
    if (shownLayoutRef.current === shownLayout) return;
    shownLayoutRef.current = shownLayout;
    const frame = requestAnimationFrame(restoreColumnScroll);
    return () => cancelAnimationFrame(frame);
  }, [shownLayout]);

  // Each desktop column keeps its offset as it scrolls, like the page itself does, so leaving by any
  // route (a task, New task, another tab) brings the person back to where they were. One capturing
  // listener on the document, because a column's scroller is re-created when a filter empties it.
  useEffect(() => {
    if (home.initialLoading) return;
    const remember = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const column = HOME_SCROLLERS.find((scroller) => scroller === target.dataset.columnScroll);
      if (!column) return;
      homeViewMemory.columnScrollTop = { ...homeViewMemory.columnScrollTop, [column]: target.scrollTop };
    };
    document.addEventListener("scroll", remember, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", remember, { capture: true });
  }, [home.initialLoading]);

  const loadedTasks = useMemo(() => allTasks(home.columns), [home.columns]);
  const projects = useMemo(() => {
    const names = new Map<string, string>();
    loadedTasks.forEach((task) => {
      if (task.projectId && task.projectName) names.set(task.projectId, task.projectName);
    });
    return [...names.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  }, [loadedTasks]);
  const filtered = query.trim() !== "" || projectId !== "all" || taskFilter !== "all";
  const filteredColumns = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase();
    const result = {} as HomeResponse["columns"];
    for (const column of HOME_COLUMNS) {
      const key = homeColumnKey(column);
      const page = home.columns[key];
      const items = page.items
        .map((task) => ({ ...task, unread: readOverrides[task.id] ?? task.unread }))
        .filter((task) => projectId === "all" || task.projectId === projectId)
        .filter((task) => taskFilter !== "unread" || task.unread)
        .filter((task) => taskFilter !== "needs_you" || task.needsYou)
        .filter((task) => {
          if (!normalizedQuery) return true;
          // The attention reason is not on the card, but it still finds the task ("question", "review").
          return [
            task.title,
            task.excerpt,
            task.attentionReason,
            task.projectName,
            ...task.participants.map((p) => p.name),
          ]
            .filter(Boolean)
            .some((value) => value?.toLocaleLowerCase().includes(normalizedQuery));
        });
      result[key] = { ...page, items };
    }
    return result;
  }, [home.columns, projectId, query, readOverrides, taskFilter]);
  const totals = useMemo(
    () =>
      Object.fromEntries(
        HOME_COLUMNS.map((column) => {
          const key = homeColumnKey(column);
          return [column, filtered ? filteredColumns[key].items.length : home.columns[key].total];
        }),
      ) as Record<HomeColumn, number>,
    [filtered, filteredColumns, home.columns],
  );

  useEffect(() => {
    const next = Object.fromEntries(loadedTasks.map((task) => [task.id, task.column])) as Record<string, HomeColumn>;
    for (const task of loadedTasks) {
      const previous = previousColumnsRef.current[task.id];
      if (previous && previous !== task.column) {
        setMovementAnnouncement(`${displayPaths(task.title)} moved to ${HOME_COLUMN_LABELS[task.column]}`);
        break;
      }
    }
    previousColumnsRef.current = next;
  }, [loadedTasks]);

  const searching = query.trim() !== "";
  const searchResults = useMemo(
    () => (searching ? newestFirst(allTasks(filteredColumns)) : []),
    [filteredColumns, searching],
  );
  // While the first page loads the panes show skeletons; an empty "All" list would read as no matches.
  // Phone and tablet only; on desktop the three columns already show every match.
  const showAllResults = searching && allResultsTab && !home.initialLoading && !sideBySide;
  const changeQuery = (value: string) => {
    setAllResultsTab((current) => allResultsTabAfterQuery(query, value, current));
    setQuery(value);
  };

  const clearFilters = () => {
    setAllResultsTab(false);
    setQuery("");
    setProjectId("all");
    setTaskFilter("all");
  };
  const openTask = (task: HomeTask) => {
    homeViewMemory.taskId = task.id;
    homeViewMemory.scrollTop = scrollViewportRef.current?.scrollTop ?? 0;
    const path = `/tasks/${encodeURIComponent(task.id)}`;
    // Only the card's own dot: the task page marks the thread read on the server when it opens
    // (`useHumanTask`), so a request from here would only repeat it.
    if (task.unread) setReadOverrides((current) => ({ ...current, [task.id]: false }));
    openTab({ kind: "chat", path, title: task.title });
    navigate(path, { viewTransition: true });
  };
  const toggleRead = (task: HomeTask) => {
    const nextUnread = !(readOverrides[task.id] ?? task.unread);
    setReadOverrides((current) => ({ ...current, [task.id]: nextUnread }));
    if (isMarketplaceTask(task) && !nextUnread) {
      void markHumanTaskRead(task.id).catch(() =>
        setReadOverrides((current) => ({ ...current, [task.id]: !nextUnread })),
      );
    }
  };
  const selectColumn = (column: HomeColumn) => {
    setAllResultsTab(false);
    setSelectedColumn(column);
    document.querySelector<HTMLElement>(`[data-testid="home-column-${column}"]`)?.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      inline: "start",
      block: "nearest",
    });
  };
  const newAgent = () => navigate(...newChatNavigation(window.location.pathname, window.location.search));
  const loadFailed = home.loadError && !home.boardLoaded;
  // The empty state has its own New task button, so the header one would only repeat it.
  const emptyState = showsHomeEmptyState({
    loading: home.initialLoading,
    loadFailed,
    filtered,
    columns: filteredColumns,
  });
  const changeSource = (next: HomeTaskSource) => {
    setSource(next);
    rememberHomeTaskSource(next);
  };

  return (
    <main className="style-maia flex h-app-screen min-w-0 flex-col overflow-hidden bg-background px-[var(--app-inset-left)] pt-[var(--app-inset-top)] pr-[var(--app-inset-right)] pb-[var(--app-inset-bottom)] text-foreground">
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-3 px-4 pt-4 pb-3 sm:px-6 lg:flex-nowrap lg:gap-y-2 lg:px-6 lg:pt-4 lg:pb-3">
        <div className="flex min-w-0 flex-1 items-center gap-2 lg:gap-4">
          <h1 className="font-heading text-2xl leading-8 font-semibold lg:text-xl">My tasks</h1>
          {HOME_TASK_SOURCE_SWITCH ? (
            <ResponsibilitySegmentedControl
              value={source}
              onChange={changeSource}
              order="human-first"
              size="adaptive"
              ariaLabel="Show agent or human tasks"
              className="hidden lg:grid"
            />
          ) : null}
        </div>
        <div className="hidden items-center gap-2 lg:flex">
          <HomeViewToggle
            view={view}
            onChange={(next) => {
              homeViewMemory.view = next;
              setView(next);
            }}
          />
          <HomeFilters
            query={query}
            projectId={projectId}
            taskFilter={taskFilter}
            projects={projects}
            onQueryChange={changeQuery}
            onProjectChange={setProjectId}
            onTaskFilterChange={setTaskFilter}
          />
        </div>
        {!emptyState && (
          // Straight to the New task page. This used to open a menu whose only working entry was
          // "AI task", which is the same destination: a task for a talent sits disabled until the
          // connected workspace ships it. One click, one place.
          <Button size="default" className={TABLET_TOUCH_BUTTON} onClick={newAgent}>
            <ScopedIcon lucide={Plus} hugeicons={PlusSignIcon} className="size-4" />
            New task
          </Button>
        )}
        <HomeMobileFilters
          className="w-full lg:hidden"
          leading={
            HOME_TASK_SOURCE_SWITCH ? (
              <ResponsibilitySegmentedControl
                value={source}
                onChange={changeSource}
                order="human-first"
                size="lg"
                ariaLabel="Show agent or human tasks"
              />
            ) : undefined
          }
          query={query}
          projectId={projectId}
          taskFilter={taskFilter}
          projects={projects}
          onQueryChange={changeQuery}
          onProjectChange={setProjectId}
          onTaskFilterChange={setTaskFilter}
        />
      </header>

      <div className="space-y-2 px-4 pb-3 empty:hidden sm:px-6 lg:px-6">
        <HomeImportStatus {...importFlow} />
        {home.delayedMinutes !== null ? (
          <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm">
            <span className="min-w-0 flex-1">Updates delayed · Last synced {home.delayedMinutes} min ago</span>
            <Button variant="ghost" size="sm" onClick={() => home.refresh()}>
              Refresh
            </Button>
          </div>
        ) : home.loadError && !home.initialLoading ? (
          <div className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            <span className="min-w-0 flex-1">Couldn't load Home.</span>
            <Button variant="ghost" size="sm" className="text-destructive" onClick={() => home.refresh()}>
              <RefreshCw className="mr-1 size-3.5" />
              Retry
            </Button>
          </div>
        ) : null}
      </div>

      <ToggleGroup
        type="single"
        value={showAllResults ? "all" : selectedColumn}
        onValueChange={(value) => {
          if (value === "all") setAllResultsTab(true);
          else if (value) selectColumn(value as HomeColumn);
        }}
        spacing={0}
        aria-label="Home columns"
        className="mx-4 flex w-auto rounded-4xl bg-muted p-1 sm:mx-6 lg:hidden"
      >
        {searching && (
          <ToggleGroupItem value="all" className={HOME_TAB_CLASS}>
            All <span className="text-muted-foreground tabular-nums">{searchResults.length}</span>
          </ToggleGroupItem>
        )}
        {HOME_COLUMNS.map((column) => (
          <ToggleGroupItem key={column} value={column} className={HOME_TAB_CLASS}>
            <span className="truncate">{HOME_COLUMN_LABELS[column]}</span>
            <span className="text-muted-foreground tabular-nums">{totals[column]}</span>
          </ToggleGroupItem>
        ))}
      </ToggleGroup>

      <div
        ref={scrollViewportRef}
        onScroll={(event) => {
          homeViewMemory.scrollTop = event.currentTarget.scrollTop;
        }}
        className={cn(
          "min-h-0 flex-1 overflow-y-auto",
          MOBILE_NAV_RESERVE_CLASS,
          // Desktop: the columns scroll themselves, so the board fills the page instead of scrolling it.
          "lg:flex lg:flex-col lg:overflow-hidden lg:pb-0",
        )}
      >
        <HomeTaskArchiveProvider archive={archiveCard}>
          <HomeBoard
            columns={filteredColumns}
            phoneResults={showAllResults ? searchResults : null}
            totals={totals}
            loading={home.initialLoading}
            loadFailed={loadFailed}
            filtered={filtered}
            taskFilter={taskFilter}
            selectedColumn={selectedColumn}
            loadingMore={home.loadingMore}
            loadMoreError={home.loadMoreError}
            moveOptions={moves.moveOptions}
            talentHolds={talentHolds}
            pendingTaskId={moves.pendingTaskId}
            onMove={(task, column) => void moves.requestMove(task, column, task.id in talentHolds)}
            onSelectedColumnChange={setSelectedColumn}
            onClearFilters={clearFilters}
            onNewAgent={newAgent}
            onLoadMore={home.loadMore}
            onOpen={openTask}
            onToggleRead={toggleRead}
            onOpenPreviousWorkspace={(_task, url) => url && openExternalUrl(url)}
            onRefresh={home.refresh}
            // The list is a desktop view; the phone keeps its column panes and tabs.
            listView={sideBySide && view === "list"}
          />
        </HomeTaskArchiveProvider>
      </div>
      <p className="sr-only" aria-live="polite">
        {movementAnnouncement}
      </p>
      {moves.finishingTask ? (
        <FinishTaskModal taskId={moves.finishingTask.id} onFinished={moves.finishLanded} onClose={moves.endFinish} />
      ) : null}
    </main>
  );
}
