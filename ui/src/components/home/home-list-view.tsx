import { LayoutGrid, List } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { Link } from "react-router-dom";
import { HOME_COLUMNS, type HomeColumn, type HomeResponse, type HomeTask, homeColumnKey } from "@/api/home";
import { GridViewIcon, LeftToRightListBulletIcon } from "@/components/maia/hugeicons";
import {
  segmentedItemVariants,
  segmentedThumbVariants,
  segmentedTrackVariants,
} from "@/components/project/responsibility-segmented-control";
import { Button, ToggleGroup, ToggleGroupItem } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import { useDesignStyle } from "@/components/ui/style-scope";
import type { TaskBillingHoldBanner } from "@/lib/billing/task-billing-hold";
import { displayPaths } from "@/lib/display-paths";
import { formatRelativeDate } from "@/lib/relative-date";
import { chatTabTarget, middleClickProps } from "@/lib/tab-targets";
import { useTabsStore } from "@/stores/tabs-store";
import { HOME_COLUMN_PRESENTATION } from "./home-column-presentation";
import { HomeTaskCardMenu, type HomeTaskMove } from "./home-task-card-actions";
import { type HomeTaskHold, HomeTaskHoldAction, useHomeTaskHold } from "./home-task-hold";
import { TaskAssigneeChip, TaskMetadata, taskStateBadge } from "./home-task-presentation";
import type { HomeRefreshOptions } from "./use-home";
import { TASK_LINK_ATTRIBUTE } from "./use-home-card-drag";

export type HomeBoardView = "board" | "list";

/** The List view's scroller, remembered by HomePage like a Board column's (`data-column-scroll`). */
export const HOME_LIST_SCROLL = "list";

/** Desktop Board / List switch: the same segmented pill track as Agent / Human, icons only. */
export function HomeViewToggle({ view, onChange }: { view: HomeBoardView; onChange: (view: HomeBoardView) => void }) {
  const style = useDesignStyle();
  return (
    <ToggleGroup
      type="single"
      value={view}
      onValueChange={(next) => {
        if (next === "board" || next === "list") onChange(next);
      }}
      aria-label="View"
      className={segmentedTrackVariants({ size: "adaptive", style })}
    >
      <span
        aria-hidden="true"
        className={segmentedThumbVariants({ size: "adaptive", style })}
        style={{ transform: `translateX(${view === "list" ? 100 : 0}%)` }}
      />
      <ToggleGroupItem value="board" aria-label="Board" className={segmentedItemVariants({ size: "adaptive", style })}>
        <ScopedIcon lucide={LayoutGrid} hugeicons={GridViewIcon} className="size-4" />
      </ToggleGroupItem>
      <ToggleGroupItem value="list" aria-label="List" className={segmentedItemVariants({ size: "adaptive", style })}>
        <ScopedIcon lucide={List} hugeicons={LeftToRightListBulletIcon} className="size-4" />
      </ToggleGroupItem>
    </ToggleGroup>
  );
}

interface HomeListViewProps {
  columns: HomeResponse["columns"];
  totals: Record<HomeColumn, number>;
  loading: boolean;
  filtered: boolean;
  loadingMore: Record<HomeColumn, boolean>;
  loadMoreError: Record<HomeColumn, boolean>;
  /** The group's own add control (the chat v1 quick add), or none. */
  quickAdd?: ReactNode;
  moveFor: (task: HomeTask) => HomeTaskMove | null;
  talentHolds: Record<string, TaskBillingHoldBanner>;
  onLoadMore: (column: HomeColumn) => void;
  onOpen: (task: HomeTask) => void;
  onToggleRead: (task: HomeTask) => void;
  onOpenPreviousWorkspace: (task: HomeTask, url: string | null) => void;
  onRefresh: (options?: HomeRefreshOptions) => void;
}

/** Desktop List view: the three statuses as bordered groups of one-line rows. Moves go through the row menu. */
export function HomeListView(props: HomeListViewProps) {
  return (
    <div
      data-column-scroll={HOME_LIST_SCROLL}
      className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 pt-1 pb-6"
    >
      {HOME_COLUMNS.map((column) => (
        <HomeListGroup key={column} column={column} {...props} />
      ))}
    </div>
  );
}

function HomeListGroup(props: HomeListViewProps & { column: HomeColumn }) {
  const { icon: ColumnIcon, label, empty } = HOME_COLUMN_PRESENTATION[props.column];
  const page = props.columns[homeColumnKey(props.column)];
  const headingId = `home-list-${props.column}-title`;
  return (
    // Groups keep their height and the list scrolls, so no group squeezes its rows out of view.
    <section aria-labelledby={headingId} className="shrink-0 overflow-hidden rounded-2xl border border-border bg-card">
      <header className="flex h-11 items-center gap-2 border-b border-border px-4">
        <ColumnIcon aria-hidden className="size-4 text-muted-foreground" />
        <h2 id={headingId} className="text-sm font-semibold">
          {label}
        </h2>
        {!props.loading && (
          <span className="text-xs tabular-nums text-muted-foreground">{props.totals[props.column]}</span>
        )}
        {props.quickAdd ? <div className="ml-auto">{props.quickAdd}</div> : null}
      </header>
      {page.items.length === 0 ? (
        <p className="px-4 py-3 text-xs text-muted-foreground">
          {props.loading ? "Loading…" : props.filtered ? "No tasks here match these filters" : empty}
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {page.items.map((task) => (
            <HomeListRow
              key={task.id}
              task={task}
              move={props.moveFor(task)}
              talentHold={props.talentHolds[task.id] ?? null}
              onOpen={props.onOpen}
              onToggleRead={props.onToggleRead}
              onOpenPreviousWorkspace={props.onOpenPreviousWorkspace}
              onRefresh={props.onRefresh}
            />
          ))}
        </ul>
      )}
      <div className="flex items-center justify-center border-t border-border py-1 text-xs text-muted-foreground empty:hidden">
        {props.loadMoreError[props.column] ? (
          <Button variant="ghost" size="sm" onClick={() => props.onLoadMore(props.column)}>
            Couldn't load more · Retry
          </Button>
        ) : page.nextCursor !== null ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={props.loadingMore[props.column]}
            onClick={() => props.onLoadMore(props.column)}
          >
            {props.loadingMore[props.column] ? "Loading…" : "Load more"}
          </Button>
        ) : null}
      </div>
    </section>
  );
}

interface HomeListRowProps {
  task: HomeTask;
  move: HomeTaskMove | null;
  /** An On hold Talent task the Marketplace won't resume for a plan reason. */
  talentHold: TaskBillingHoldBanner | null;
  onOpen: (task: HomeTask) => void;
  onToggleRead: (task: HomeTask) => void;
  onOpenPreviousWorkspace: (task: HomeTask, url: string | null) => void;
  onRefresh: (options?: HomeRefreshOptions) => void;
}

/** A row reads billing only when its task is held, as a Board card does. */
function HomeListRow(props: HomeListRowProps) {
  return props.task.hold ? <HeldHomeListRow {...props} /> : <HomeListRowView {...props} billingHold={null} />;
}

function HeldHomeListRow(props: HomeListRowProps) {
  return <HomeListRowView {...props} billingHold={useHomeTaskHold(props.task, props.onRefresh)} />;
}

function HomeListRowView(props: HomeListRowProps & { billingHold: HomeTaskHold | null }) {
  const { task } = props;
  const hold: Pick<HomeTaskHold, "state" | "action"> | null = props.billingHold ?? props.talentHold;
  const holdState = hold?.state ?? null;
  const showsState = taskStateBadge(task, holdState) !== null;
  const shownTitle = displayPaths(task.title);
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    props.onOpen(task);
  };
  return (
    <li
      data-testid={`task-row-${task.id}`}
      data-task-id={task.id}
      className="relative flex h-12 items-center gap-3 px-4 transition-colors hover:bg-muted/50 has-[:focus-visible]:bg-muted/50 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-inset"
    >
      <span aria-hidden className={cn("size-2 shrink-0 rounded-full", task.unread && "bg-destructive")} />
      {/* The whole row opens the task; the chips, actions and menu sit above the link's stretched area. */}
      <Link
        to={`/tasks/${encodeURIComponent(task.id)}`}
        {...{ [TASK_LINK_ATTRIBUTE]: "" }}
        onClick={open}
        // The wheel opens an in-app tab in the background, as a Board card does.
        {...middleClickProps(() => useTabsStore.getState().openTab(chatTabTarget(task), { background: true }))}
        // Named by the title; described by who is on it (and Unread), when, and its state, as a card is.
        aria-describedby={`${task.id}-row-assignee ${task.id}-row-time${showsState ? ` ${task.id}-row-state` : ""}`}
        title={shownTitle}
        className={cn(
          "min-w-0 flex-1 truncate text-sm outline-none after:absolute after:inset-0",
          task.unread ? "font-semibold" : "font-medium",
        )}
      >
        {shownTitle}
      </Link>
      <div className="relative flex shrink-0 items-center gap-2">
        <TaskMetadata task={task} holdState={holdState} id={`${task.id}-row-state`} />
        <HomeTaskHoldAction task={task} billingHold={props.billingHold} hold={hold} />
        <TaskAssigneeChip task={task} id={`${task.id}-row-assignee`} />
        <span id={`${task.id}-row-time`} className="w-12 text-right text-xs tabular-nums text-muted-foreground">
          {formatRelativeDate(task.lastActivityAt)}
        </span>
        <HomeTaskCardMenu
          task={task}
          previousWorkspaceUrl={task.previousWorkspaceUrl}
          move={props.move}
          onOpen={props.onOpen}
          onToggleRead={props.onToggleRead}
          onOpenPreviousWorkspace={props.onOpenPreviousWorkspace}
        />
      </div>
    </li>
  );
}
