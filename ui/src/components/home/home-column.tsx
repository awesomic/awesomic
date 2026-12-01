import type { ReactNode } from "react";
import type { HomeColumn as HomeColumnId, HomeTask } from "@/api/home";
import type { HumanMoveOption, HumanMoveOptions } from "@/api/human-task";
import { Button, Skeleton } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import type { TaskBillingHoldBanner } from "@/lib/billing/task-billing-hold";
import { cardDropOutcome } from "@/lib/home-card-drag";
import { homeMoveAction } from "@/lib/home-task-moves";
import { HOME_COLUMN_PRESENTATION } from "./home-column-presentation";
import { HomeTaskCard } from "./home-task-card";
import type { HomeTaskMove } from "./home-task-card-actions";
import type { HomeRefreshOptions } from "./use-home";
import { type HomeCardDragSurface, LANDING_SLOT_ATTRIBUTE } from "./use-home-card-drag";

const SKELETON_KEYS = ["first", "second", "third"] as const;

interface HomeColumnProps {
  quickAdd?: ReactNode;
  column: HomeColumnId;
  items: readonly HomeTask[];
  total: number;
  loading: boolean;
  loadingMore: boolean;
  loadMoreError: boolean;
  hasMore: boolean;
  /** A filter or search is on, so an empty column says so instead of "nothing here". */
  filtered: boolean;
  dropZoneIndex: number;
  /**
   * Set while a card is dragged: what the owning system said about this column for that card, and
   * the card's own column and height for the landing slot.
   */
  dragTarget: {
    option: HumanMoveOption;
    over: boolean;
    taskId: string;
    fromColumn: HomeColumnId;
    height: number;
  } | null;
  moveOptions: Record<string, HumanMoveOptions | null>;
  /** On hold Talent cards refused Active for a plan reason (`useHomeTalentHolds`). */
  talentHolds: Record<string, TaskBillingHoldBanner>;
  pendingTaskId: string | null;
  /** A card that came back after its move did not hold; it fades in where it returned. */
  returningTaskId: string | null;
  onMove: (task: HomeTask, column: HomeColumnId) => void;
  /** A movable card's drag handlers, or null where the pointer cannot drag (touch). */
  dragSurfaceFor: (task: HomeTask) => HomeCardDragSurface | null;
  onLoadMore: () => void;
  onOpen: (task: HomeTask) => void;
  onToggleRead: (task: HomeTask) => void;
  onOpenPreviousWorkspace: (task: HomeTask, url: string | null) => void;
  /** Reads the board again after a held task's Start task. */
  onRefresh: (options?: HomeRefreshOptions) => void;
}

/** A card's move affordances, or null while the owning system has not answered for it. */
export function homeTaskMove(
  task: HomeTask,
  moveOptions: Record<string, HumanMoveOptions | null>,
  onMove: (task: HomeTask, column: HomeColumnId) => void,
  dragSurfaceFor: (task: HomeTask) => HomeCardDragSurface | null,
): HomeTaskMove | null {
  const options = moveOptions[task.id];
  return options ? { options, onMove: (column) => onMove(task, column), dragSurface: dragSurfaceFor(task) } : null;
}

export function HomeColumn(props: HomeColumnProps) {
  const headingId = `home-column-${props.column}-title`;
  const { icon: ColumnIcon, label, empty } = HOME_COLUMN_PRESENTATION[props.column];
  const target = props.dragTarget;
  const action = target ? homeMoveAction(target.option) : "none";
  // Done refused with `finish_flow_required` is a valid drop: it opens the rating dialog.
  const blocked = typeof action === "object" ? action.refused : null;
  // Where the card will land: the top of this column, the same place the move shows it.
  const landing =
    target?.over && cardDropOutcome(target.fromColumn, props.column, target.option) === "land" ? target.height : null;
  const landingSlot = landing !== null && (
    <li
      {...{ [LANDING_SLOT_ATTRIBUTE]: "" }}
      aria-hidden
      style={{ height: landing }}
      className="rounded-lg border-2 border-dashed border-ring/60 bg-muted/40 motion-safe:animate-in motion-safe:fade-in-0"
    />
  );
  const moveFor = (task: HomeTask) => homeTaskMove(task, props.moveOptions, props.onMove, props.dragSurfaceFor);
  return (
    <section
      data-testid={`home-column-${props.column}`}
      data-drop-zone-index={props.dropZoneIndex}
      aria-labelledby={headingId}
      className={cn(
        // Phone: one full-width pane per column, picked by the tabs above. Desktop: a tinted panel the
        // cards sit on; the three share the page height and each scrolls its own cards, so the column
        // headers stay in view. `relative` keeps the phone's screen-reader-only heading inside its pane:
        // positioned against the page, it widened the board past the screen and pushed the nav off it.
        "relative flex min-w-0 shrink-0 basis-full snap-start flex-col px-4 sm:px-6",
        "lg:min-h-0 lg:flex-1 lg:shrink lg:basis-0 lg:rounded-xl lg:bg-muted lg:p-2",
        target?.over && (action === "move" || action === "finish") && "ring-2 ring-ring",
        // The desktop panel is already muted; a refusing column fades its panel so the cue survives there.
        blocked && "bg-muted/50 lg:bg-muted/50",
      )}
    >
      {/* The phone's tabs already name the column and its count; the heading stays for screen readers. */}
      <div className={cn("flex shrink-0 items-center gap-2 px-2 pt-1.5 pb-2.5", !props.quickAdd && "max-lg:sr-only")}>
        <ColumnIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <h2 id={headingId} className="text-sm font-semibold text-foreground">
          {label}
        </h2>
        {!props.loading && <span className="text-xs tabular-nums text-muted-foreground">{props.total}</span>}
        {props.quickAdd ? <div className="ml-auto">{props.quickAdd}</div> : null}
      </div>
      {blocked && (
        // The Marketplace's own sentence for why this card cannot land here, readable while dragging.
        <p
          data-testid={`home-column-${props.column}-blocked`}
          className="mb-2 rounded-md border border-dashed border-border px-2 py-1.5 text-xs text-muted-foreground"
        >
          {blocked}
        </p>
      )}
      <div data-column-scroll={props.column} className="min-h-0 lg:flex-1 lg:overflow-y-auto">
        {props.loading ? (
          <div className="flex flex-col gap-2" aria-hidden>
            {SKELETON_KEYS.map((key) => (
              <div key={key} className="space-y-2 rounded-lg border border-border/70 bg-card p-3.5">
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-3 w-full" />
                <Skeleton className="h-5 w-24" />
              </div>
            ))}
          </div>
        ) : props.items.length === 0 ? (
          landingSlot ? (
            <ul className="flex flex-col gap-2">{landingSlot}</ul>
          ) : (
            <p className="px-2 py-3 text-xs text-muted-foreground">
              {props.filtered ? "No tasks here match these filters" : empty}
            </p>
          )
        ) : (
          <>
            <ul className={cn("flex flex-col gap-2", blocked && "opacity-60")}>
              {landingSlot}
              {props.items.map((task) => (
                <HomeTaskCard
                  key={task.id}
                  task={task}
                  move={moveFor(task)}
                  talentHold={props.talentHolds[task.id] ?? null}
                  dragging={target?.taskId === task.id || props.pendingTaskId === task.id}
                  returning={props.returningTaskId === task.id}
                  onOpen={props.onOpen}
                  onToggleRead={props.onToggleRead}
                  onOpenPreviousWorkspace={props.onOpenPreviousWorkspace}
                  onRefresh={props.onRefresh}
                />
              ))}
            </ul>
            <div className="flex items-center justify-center pt-2 text-xs text-muted-foreground empty:hidden">
              {props.loadMoreError ? (
                <Button variant="ghost" size="sm" onClick={props.onLoadMore}>
                  Couldn't load more · Retry
                </Button>
              ) : props.hasMore ? (
                <Button variant="ghost" size="sm" disabled={props.loadingMore} onClick={props.onLoadMore}>
                  {props.loadingMore ? "Loading…" : "Load more"}
                </Button>
              ) : null}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
