import { Fragment, type ReactElement, useState, useSyncExternalStore } from "react";
import type { Schedule, ScheduleExecution } from "@/api/scheduled-runs";
import { Badge, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import {
  formatExecutionCost,
  formatExecutionModel,
  formatExecutionRouteDetail,
  formatExecutionTokens,
  formatNextRun,
  formatRunAge,
  formatScheduleMoment,
  recurrenceToHuman,
} from "@/lib/scheduled-runs-format";
import { ExecutionActions, ExecutionActionsMenu, ExecutionLog, executionHasLog } from "./execution-parts";
import { ExecutionStatusDotBadge } from "./StatusBadge";

interface ExecutionsTableProps {
  executions: readonly ScheduleExecution[];
  schedulesById: ReadonlyMap<string, Schedule>;
  projectNamesById: ReadonlyMap<string, string>;
  nextPendingFire: string | null;
}

const HEAD_CLASS = "h-10 text-xs text-muted-foreground";
/**
 * Two icon buttons and their gap plus the cell's 12px / 16px padding: 2×32 + 4 with a mouse, and the
 * 40px tablet touch targets (`TABLET_TOUCH_ICON_BUTTON`) need 16px more, or they eat into the Cost cell.
 */
const ACTIONS_COLUMN_CLASS = "w-24 not-phone:pointer-coarse:w-28";
/**
 * Status, Fired at, Cost and actions take fixed widths (512px; 704px once Model shows at `xl`; 16px more on
 * a touch tablet). The table keeps at least 128px / 160px for Schedule on top of that (so a 1024px window
 * still fits it whole) and scrolls sideways inside its card when the window is narrower, instead of
 * squeezing the titles to nothing.
 */
const TABLE_MIN_WIDTH_CLASS =
  "min-w-160 not-phone:pointer-coarse:min-w-164 xl:min-w-216 xl:not-phone:pointer-coarse:min-w-220";
/** Tailwind's `xl` breakpoint, where the Model column appears (`xl:table-cell`). */
const MODEL_COLUMN_QUERY = "(min-width: 80rem)";

function isModelColumnShown(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia(MODEL_COLUMN_QUERY).matches;
}

function subscribeModelColumn(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(MODEL_COLUMN_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/**
 * How many columns the table renders right now. A full-width row (the log, the empty state) must span
 * exactly that many: in a fixed-layout table a wider colSpan adds a phantom auto column, which takes half
 * of the Schedule column's width whenever Model is hidden.
 */
function useColumnCount(): number {
  return useSyncExternalStore(subscribeModelColumn, isModelColumnShown, () => true) ? 6 : 5;
}

/**
 * "Recent runs" on the Scheduled runs page: one row per run in the Maia table card
 * (the Projects list surface). Cells read as two lines — what, then its context — and
 * a run's log opens as a full-width row under it. Phones get one compact card per run: title and
 * "…", status with when it fired, then model against cost · tokens.
 */
export function ExecutionsTable({
  executions,
  schedulesById,
  projectNamesById,
  nextPendingFire,
}: ExecutionsTableProps): ReactElement {
  const [openLogId, setOpenLogId] = useState<string | null>(null);
  const columnCount = useColumnCount();
  const toggleLog = (id: string) => setOpenLogId((current) => (current === id ? null : id));
  const scheduleContext = (schedule: Schedule | undefined): string => {
    if (!schedule) return "—";
    const project = schedule.projectId ? (projectNamesById.get(schedule.projectId) ?? null) : null;
    return `${project ?? "Team-wide"} · ${recurrenceToHuman(schedule.recurrence)}`;
  };

  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3 phone:items-baseline">
        <h2 className="whitespace-nowrap text-lg font-medium text-foreground phone:text-base phone:font-semibold">
          Recent runs
        </h2>
        {nextPendingFire ? (
          <>
            <span className="truncate text-sm text-muted-foreground not-phone:hidden">
              Next run{" "}
              <span className="font-medium text-foreground tabular-nums">{formatScheduleMoment(nextPendingFire)}</span>
            </span>
            <Badge variant="outline" size="md" className="font-normal text-muted-foreground phone:hidden">
              Next fire <span className="font-medium text-foreground">{formatNextRun(nextPendingFire)}</span>
            </Badge>
          </>
        ) : null}
      </div>

      {/* Phone: one compact card per run. */}
      <div className="grid gap-2 not-phone:hidden">
        {executions.map((execution) => {
          const schedule = schedulesById.get(execution.scheduledRunId);
          const logOpen = openLogId === execution.id;
          const age = formatRunAge(execution.scheduledFor);
          return (
            <article key={execution.id} className="min-w-0 rounded-2xl bg-card px-4 py-3 ring-1 ring-foreground/10">
              <div className="flex items-center gap-2">
                <h3 className="min-w-0 flex-1 truncate font-medium text-foreground">{schedule?.title ?? "—"}</h3>
                {/* Pull the "…" button's padding into the card edge so its dots align with the text below. */}
                <div className="-mr-2">
                  <ExecutionActionsMenu
                    execution={execution}
                    runLabel={schedule?.title ?? "this run"}
                    canLog={executionHasLog(execution, schedule)}
                    logOpen={logOpen}
                    onToggleLog={() => toggleLog(execution.id)}
                  />
                </div>
              </div>
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <ExecutionStatusDotBadge status={execution.status} />
                <span className="truncate tabular-nums">
                  {formatScheduleMoment(execution.scheduledFor)}
                  {age ? ` · ${age}` : null}
                </span>
              </div>
              <div className="mt-3 flex items-baseline justify-between gap-3 border-t pt-2.5 text-sm">
                <span className="truncate text-muted-foreground">{formatExecutionModel(execution)}</span>
                <span className="shrink-0 tabular-nums">
                  <span className="font-medium text-foreground">{formatExecutionCost(execution)}</span>
                  <span className="text-muted-foreground"> · {formatExecutionTokens(execution)}</span>
                </span>
              </div>
              {logOpen ? (
                <div className="mt-3">
                  <ExecutionLog execution={execution} schedule={schedule} />
                </div>
              ) : null}
            </article>
          );
        })}
        {executions.length === 0 && (
          <div className="rounded-2xl px-4 py-8 text-center text-sm text-muted-foreground ring-1 ring-foreground/10">
            No runs yet.
          </div>
        )}
      </div>

      {/* Desktop and tablet: the table. */}
      <div className="hidden overflow-hidden rounded-2xl bg-card ring-1 ring-foreground/10 not-phone:block">
        <Table className={cn("table-fixed", TABLE_MIN_WIDTH_CLASS)}>
          <TableHeader className="bg-muted/40">
            <TableRow className="hover:bg-transparent">
              <TableHead className={cn(HEAD_CLASS, "pl-4")}>Schedule</TableHead>
              <TableHead className={cn(HEAD_CLASS, "w-32")}>Status</TableHead>
              <TableHead className={cn(HEAD_CLASS, "w-36")}>Fired at</TableHead>
              <TableHead className={cn(HEAD_CLASS, "hidden w-48 xl:table-cell")}>Model</TableHead>
              <TableHead className={cn(HEAD_CLASS, "w-36")}>
                {/* Maia's head cell pins text-left; align the label with the right-aligned amounts. */}
                <div className="text-right">Cost</div>
              </TableHead>
              <TableHead className={cn(HEAD_CLASS, ACTIONS_COLUMN_CLASS, "pr-4")}>
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {executions.map((execution) => {
              const schedule = schedulesById.get(execution.scheduledRunId);
              const logOpen = openLogId === execution.id;
              const age = formatRunAge(execution.scheduledFor);
              return (
                <Fragment key={execution.id}>
                  <TableRow className={cn(logOpen && "border-b-0 bg-muted/30")}>
                    <TableCell className="py-2.5 pl-4">
                      <div className="flex min-w-0 flex-col">
                        <span className="truncate font-medium text-foreground">{schedule?.title ?? "—"}</span>
                        <span className="truncate text-xs text-muted-foreground">{scheduleContext(schedule)}</span>
                      </div>
                    </TableCell>
                    <TableCell className="py-2.5">
                      <ExecutionStatusDotBadge status={execution.status} />
                    </TableCell>
                    <TableCell className="py-2.5">
                      <div className="flex flex-col tabular-nums">
                        <span className="text-foreground">{formatNextRun(execution.scheduledFor)}</span>
                        {age ? <span className="text-xs text-muted-foreground">{age}</span> : null}
                      </div>
                    </TableCell>
                    <TableCell className="hidden py-2.5 xl:table-cell">
                      <div className="flex min-w-0 flex-col">
                        <span className="truncate text-foreground">{formatExecutionModel(execution)}</span>
                        <span className="truncate text-xs text-muted-foreground">
                          {formatExecutionRouteDetail(execution)}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell className="py-2.5 text-right">
                      <div className="flex flex-col tabular-nums">
                        <span className="font-medium text-foreground">{formatExecutionCost(execution)}</span>
                        <span className="text-xs text-muted-foreground">{formatExecutionTokens(execution)}</span>
                      </div>
                    </TableCell>
                    <TableCell className="py-2.5 pr-4">
                      <ExecutionActions
                        execution={execution}
                        runLabel={schedule?.title ?? "this run"}
                        canLog={executionHasLog(execution, schedule)}
                        logOpen={logOpen}
                        onToggleLog={() => toggleLog(execution.id)}
                      />
                    </TableCell>
                  </TableRow>
                  {logOpen ? (
                    <TableRow className="bg-muted/30 hover:bg-muted/30">
                      <TableCell colSpan={columnCount} className="whitespace-normal px-4 pt-0 pb-3">
                        <ExecutionLog execution={execution} schedule={schedule} />
                      </TableCell>
                    </TableRow>
                  ) : null}
                </Fragment>
              );
            })}
            {executions.length === 0 && (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={columnCount} className="py-8 text-center text-muted-foreground">
                  No runs yet.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}
