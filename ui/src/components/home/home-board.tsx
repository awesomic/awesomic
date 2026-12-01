import { Inbox, Plus } from "lucide-react";
import { useEffect, useLayoutEffect, useRef } from "react";
import type { HomeColumn as HomeColumnId, HomeResponse, HomeTask } from "@/api/home";
import { HOME_COLUMNS, homeColumnKey } from "@/api/home";
import type { HumanMoveOptions } from "@/api/human-task";
import { InboxIcon, PlusSignIcon } from "@/components/maia/hugeicons";
import { Button, Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import type { TaskBillingHoldBanner } from "@/lib/billing/task-billing-hold";
import { landedCardState } from "@/lib/home-card-drag";
import { isChatV1Enabled } from "../../lib/chat-v1";
import { useAuthStore } from "../../stores/auth-store";
import { HomeCardDragPreview } from "./home-card-drag-preview";
import { HomeColumn, homeTaskMove } from "./home-column";
import type { HomeTaskFilter } from "./home-filters";
import { HomeListView } from "./home-list-view";
import { HomeTaskCard } from "./home-task-card";
import { HomeTaskQuickAdd } from "./home-task-quick-add";
import type { HomeRefreshOptions } from "./use-home";
import { useHomeCardDrag } from "./use-home-card-drag";

/** How long a dropped card is watched for coming back (the move request's answer). */
const LANDED_WINDOW_MS = 10_000;
/** Long enough for the returning card's fade-in to play once. */
const RETURN_FADE_MS = 500;

interface HomeBoardProps {
  /** Desktop List view in place of the board columns; the phone keeps its column panes. */
  listView?: boolean;
  columns: HomeResponse["columns"];
  /** Phone search on its "All" tab: every match in one list, in place of the three panes. */
  phoneResults: readonly HomeTask[] | null;
  totals: Record<HomeColumnId, number>;
  loading: boolean;
  /** No read of the current board has succeeded and the last one failed: the page's error banner and
   * Retry speak for the empty board, which must not claim "no tasks" or "no matches". */
  loadFailed: boolean;
  filtered: boolean;
  taskFilter: HomeTaskFilter;
  selectedColumn: HomeColumnId;
  loadingMore: Record<HomeColumnId, boolean>;
  loadMoreError: Record<HomeColumnId, boolean>;
  /** The Marketplace's move answers per task; a task without one cannot be moved yet. */
  moveOptions: Record<string, HumanMoveOptions | null>;
  /** On hold Talent cards refused Active for a plan reason (`useHomeTalentHolds`). */
  talentHolds: Record<string, TaskBillingHoldBanner>;
  /** A card dropped on Done, waiting there while the rating dialog is open. */
  pendingTaskId: string | null;
  onMove: (task: HomeTask, column: HomeColumnId) => void;
  onSelectedColumnChange: (column: HomeColumnId) => void;
  onClearFilters: () => void;
  onNewAgent: () => void;
  onNewTalent?: () => void;
  onLoadMore: (column: HomeColumnId) => void;
  onOpen: (task: HomeTask) => void;
  onToggleRead: (task: HomeTask) => void;
  onOpenPreviousWorkspace: (task: HomeTask, url: string | null) => void;
  /** Reads the board again after a held task's Start task. */
  onRefresh: (options?: HomeRefreshOptions) => void;
}

function itemCountOf(columns: HomeResponse["columns"]): number {
  return Object.values(columns).reduce((sum, page) => sum + page.items.length, 0);
}

/** True when the board shows its "Nothing here yet" empty state, which carries its own New task button. */
export function showsHomeEmptyState(state: {
  loading: boolean;
  loadFailed: boolean;
  filtered: boolean;
  columns: HomeResponse["columns"];
}): boolean {
  return !state.loading && !state.loadFailed && !state.filtered && itemCountOf(state.columns) === 0;
}

export function HomeBoard(props: HomeBoardProps) {
  useEffect(() => {
    const refresh = () => props.onRefresh();
    window.addEventListener("studio:work-item-changed", refresh);
    return () => window.removeEventListener("studio:work-item-changed", refresh);
  }, [props.onRefresh]);
  const splitTasks = useAuthStore((state) => isChatV1Enabled(state.user));
  return <HomeBoardContents {...props} splitTasks={splitTasks} />;
}

function HomeBoardContents(props: HomeBoardProps & { splitTasks: boolean }) {
  const viewportRef = useRef<HTMLDivElement>(null);
  // A card drags from anywhere on it with a fine pointer; touch scrolls and uses "Move to" in the
  // card menu. Columns are drop zones by index, so a drop resolves to HOME_COLUMNS[index].
  const { dragging, dragSurfaceFor, previewRef, landed, clearLanded } = useHomeCardDrag({
    moveOptions: props.moveOptions,
    onMove: props.onMove,
  });
  // A card that landed but shows up in another column came back (refused by the server, or the
  // rating dialog was cancelled): it fades in there once instead of snapping back.
  const landedState = landed ? landedCardState(landed, props.columns) : "unknown";
  const returningTaskId = landed && landedState === "returned" ? landed.taskId : null;
  useEffect(() => {
    // The card shows in its landed column at once (optimistic), so "held" alone proves nothing:
    // the server can still refuse it. Remember the drop for a short window, and forget it right
    // after a return has faded in, so a later move by another path never replays the fade.
    // While the rating dialog is open the card waits in Done: keep watching, however long it takes,
    // so a cancel still fades it back.
    if (!landed || props.pendingTaskId === landed.taskId) return;
    const timer = window.setTimeout(clearLanded, landedState === "returned" ? RETURN_FADE_MS : LANDED_WINDOW_MS);
    return () => window.clearTimeout(timer);
  }, [landed, landedState, clearLanded, props.pendingTaskId]);
  const showingPanes = props.phoneResults === null && (props.loading || itemCountOf(props.columns) > 0);
  // The phone panes lose their scroll position whenever they are hidden (search's "All" tab, an empty
  // result) or first mount: put the chosen column back in view, so the tab and the cards agree.
  // The desktop List unmounts the panes too, so leaving it (a window narrowed to phone width) re-aligns them.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only re-align when the panes reappear.
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!showingPanes || props.listView || !viewport || viewport.clientWidth === 0) return;
    viewport.scrollLeft = HOME_COLUMNS.indexOf(props.selectedColumn) * viewport.clientWidth;
  }, [showingPanes, props.listView]);
  const draggedOptions = dragging ? props.moveOptions[dragging.task.id] : null;
  const itemCount = itemCountOf(props.columns);
  const onScroll = () => {
    const viewport = viewportRef.current;
    if (!viewport || viewport.clientWidth === 0) return;
    const index = Math.round(viewport.scrollLeft / viewport.clientWidth);
    const column = HOME_COLUMNS[Math.min(index, HOME_COLUMNS.length - 1)];
    if (column && column !== props.selectedColumn) props.onSelectedColumnChange(column);
  };

  // One rule decides "Nothing here yet", shared with HomePage so its header button hides exactly then.
  if (showsHomeEmptyState(props)) {
    return (
      // min-h-full centres the block in the visible board on phones too, where the board scrolls as a plain block.
      <Empty className="min-h-full">
        {/* Phone rhythm: icon 24 px to title, title 8 px to body; body to button stays the Empty gap (24 px). */}
        <EmptyHeader className="gap-3 max-md:gap-2">
          <EmptyMedia variant="icon" className="size-16 rounded-2xl max-md:mb-4">
            <ScopedIcon lucide={Inbox} hugeicons={InboxIcon} className="size-8" />
          </EmptyMedia>
          <EmptyTitle className="text-xl font-semibold">Nothing here yet</EmptyTitle>
          <EmptyDescription className="text-sm leading-relaxed">
            Tasks with your talents and AI agents will show up here.
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent className="flex-row justify-center">
          <Button size="lg" onClick={props.onNewAgent}>
            <ScopedIcon lucide={Plus} hugeicons={PlusSignIcon} data-icon="inline-start" />
            New task
          </Button>
          {props.onNewTalent && (
            <Button variant="outline" size="sm" onClick={props.onNewTalent}>
              Task for a talent ↗
            </Button>
          )}
        </EmptyContent>
      </Empty>
    );
  }

  // Unfiltered and loaded, an empty board already returned its "Nothing here yet" above.
  if (!props.loading && itemCount === 0 && (props.filtered || props.loadFailed)) {
    // Nothing loaded because the read failed, so neither "Nothing here yet" nor "No tasks found" is true.
    if (props.loadFailed) return null;
    if (props.filtered) {
      return (
        <Empty className="min-h-64">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ScopedIcon lucide={Inbox} hugeicons={InboxIcon} />
            </EmptyMedia>
            <EmptyTitle>
              {props.taskFilter === "unread"
                ? "You're all caught up"
                : props.taskFilter === "needs_you"
                  ? "Nothing needs you right now"
                  : "No tasks found"}
            </EmptyTitle>
            <EmptyDescription>Try adjusting your filters or search query.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" onClick={props.onClearFilters}>
              Clear filters
            </Button>
          </EmptyContent>
        </Empty>
      );
    }
  }

  const columnsWithMore = HOME_COLUMNS.filter((column) => props.columns[homeColumnKey(column)].nextCursor !== null);

  return (
    <>
      {dragging && <HomeCardDragPreview drag={dragging} previewRef={previewRef} />}
      {props.phoneResults && (
        <section aria-label="All matching tasks" className="px-4 py-4 sm:px-6 lg:hidden">
          {/* No match at all is the board's empty state above, so this list always has cards. */}
          <ul className="flex flex-col gap-2">
            {props.phoneResults.map((task) => (
              <HomeTaskCard
                key={task.id}
                task={task}
                move={homeTaskMove(task, props.moveOptions, props.onMove, dragSurfaceFor)}
                talentHold={props.talentHolds[task.id] ?? null}
                dragging={props.pendingTaskId === task.id}
                onOpen={props.onOpen}
                onToggleRead={props.onToggleRead}
                onOpenPreviousWorkspace={props.onOpenPreviousWorkspace}
                onRefresh={props.onRefresh}
              />
            ))}
          </ul>
          {/* Search runs over the pages already loaded, so older tasks stay one tap away here too. */}
          {columnsWithMore.length > 0 && (
            <div className="flex justify-center pt-2">
              <Button
                variant="ghost"
                size="sm"
                disabled={columnsWithMore.some((column) => props.loadingMore[column])}
                onClick={() => {
                  for (const column of columnsWithMore) props.onLoadMore(column);
                }}
              >
                {columnsWithMore.some((column) => props.loadingMore[column])
                  ? "Loading…"
                  : columnsWithMore.some((column) => props.loadMoreError[column])
                    ? "Couldn't load more · Retry"
                    : "Load more"}
              </Button>
            </div>
          )}
        </section>
      )}
      {props.listView ? null : (
        <div
          ref={viewportRef}
          aria-busy={props.loading || undefined}
          onScroll={onScroll}
          className={cn(
            // Phone panes are exactly the viewport wide (their padding is inside), so a swipe lands on
            // one column and the next one never peeks in from the edge.
            "flex min-h-0 flex-1 snap-x snap-mandatory overflow-x-auto py-4",
            "lg:gap-3 lg:overflow-x-visible lg:px-6 lg:pt-1 lg:pb-6",
            props.phoneResults && "max-lg:hidden",
          )}
        >
          {HOME_COLUMNS.map((column) => {
            const key = homeColumnKey(column);
            const page = props.columns[key];
            return (
              <HomeColumn
                key={column}
                column={column}
                {...(props.splitTasks ? { quickAdd: <HomeTaskQuickAdd onRefresh={props.onRefresh} /> } : {})}
                dropZoneIndex={HOME_COLUMNS.indexOf(column)}
                dragTarget={
                  dragging && draggedOptions
                    ? {
                        option: draggedOptions[column],
                        over: dragging.over === column,
                        taskId: dragging.task.id,
                        fromColumn: dragging.task.column,
                        height: dragging.height,
                      }
                    : null
                }
                moveOptions={props.moveOptions}
                talentHolds={props.talentHolds}
                pendingTaskId={props.pendingTaskId}
                returningTaskId={returningTaskId}
                onMove={props.onMove}
                dragSurfaceFor={dragSurfaceFor}
                items={page.items}
                total={props.totals[column]}
                loading={props.loading}
                loadingMore={props.loadingMore[column]}
                loadMoreError={props.loadMoreError[column]}
                hasMore={page.nextCursor !== null}
                filtered={props.filtered}
                onLoadMore={() => props.onLoadMore(column)}
                onOpen={props.onOpen}
                onToggleRead={props.onToggleRead}
                onOpenPreviousWorkspace={props.onOpenPreviousWorkspace}
                onRefresh={props.onRefresh}
              />
            );
          })}
        </div>
      )}
      {props.listView && (
        <div className="flex min-h-0 flex-1 flex-col">
          <HomeListView
            columns={props.columns}
            totals={props.totals}
            loading={props.loading}
            filtered={props.filtered}
            loadingMore={props.loadingMore}
            loadMoreError={props.loadMoreError}
            {...(props.splitTasks ? { quickAdd: <HomeTaskQuickAdd onRefresh={props.onRefresh} /> } : {})}
            // Rows move through their menu; dragging stays a board gesture.
            moveFor={(task) => homeTaskMove(task, props.moveOptions, props.onMove, () => null)}
            talentHolds={props.talentHolds}
            onLoadMore={props.onLoadMore}
            onOpen={props.onOpen}
            onToggleRead={props.onToggleRead}
            onOpenPreviousWorkspace={props.onOpenPreviousWorkspace}
            onRefresh={props.onRefresh}
          />
        </div>
      )}
    </>
  );
}
