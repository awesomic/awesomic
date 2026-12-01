import { COST_WINDOW_DAYS, type TaskLens, type TaskSearchFilters } from "../domain/task.ts";
import {
  countTasksByLens,
  type DailySeries,
  readCostPerDay,
  readCreatedPerDay,
  readFailingPerDay,
  type TaskQueryable,
} from "../infra/task-repository.ts";

const DAY_MS = 86_400_000;

export interface TaskMetrics {
  /** The UTC days the series cover, oldest first, ending today. */
  days: string[];
  cards: {
    /** Active tasks, with how many were created on each of `days`. */
    active: { count: number; perDay: number[] };
    stuck: { count: number };
    /** Tasks with a failed session in the last 24 hours, with how many had one on each of `days`. */
    failing: { count: number; perDay: number[] };
    waitingClient: { count: number };
    /** AI cost over the last `COST_WINDOW_DAYS` days, in USD, with each day's. */
    cost: { totalUsd: number; perDay: number[] };
  };
  /** How many tasks each lens holds under the caller's filters: the list for `lens=<id>` has this total. */
  lensCounts: Record<TaskLens, number>;
}

const DEFAULTS: TaskSearchFilters = { query: null, kind: "all", projectId: null, teamId: null, lifecycle: "active" };

const isDefault = (filters: TaskSearchFilters) =>
  filters.query === null &&
  filters.kind === "all" &&
  filters.projectId === null &&
  filters.teamId === null &&
  filters.lifecycle === "active";

const perDay = (days: string[], series: DailySeries) => days.map((day) => series.get(day) ?? 0);

/**
 * The Tasks page's numbers: the metric cards (all active tasks, whatever the list's filters) and the lens
 * chips' counts (under the list's filters). Every count is `countTasksByLens`: the lens as a filter, the very
 * condition `searchTasksPage` applies for `lens=<id>`, so a chip and its list cannot disagree.
 *
 * One request holds few connections: the one or two count statements (all five lens counts and the total each in
 * one), then the three daily series one after another. The page re-asks on every pause in typing and an aborted
 * fetch does not cancel the server's queries, so a burst here must not be able to drain the worker's pool.
 */
export async function readTaskMetrics(
  db: TaskQueryable,
  filters: TaskSearchFilters,
  stuckBriefMinutes: number,
  now: Date = new Date(),
): Promise<TaskMetrics> {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const from = new Date(today - (COST_WINDOW_DAYS - 1) * DAY_MS);
  const days = Array.from({ length: COST_WINDOW_DAYS }, (_, index) =>
    new Date(from.getTime() + index * DAY_MS).toISOString().slice(0, 10),
  );
  const [global, mine] = await Promise.all([
    countTasksByLens(db, DEFAULTS, stuckBriefMinutes),
    isDefault(filters) ? null : countTasksByLens(db, filters, stuckBriefMinutes),
  ]);
  const created = await readCreatedPerDay(db, from);
  const failing = await readFailingPerDay(db, from);
  const cost = await readCostPerDay(db, from);
  const costPerDay = perDay(days, cost);
  return {
    days,
    cards: {
      active: { count: global.total, perDay: perDay(days, created) },
      stuck: { count: global.lenses.stuck },
      failing: { count: global.lenses.failing, perDay: perDay(days, failing) },
      waitingClient: { count: global.lenses.waiting_client },
      cost: { totalUsd: costPerDay.reduce((sum, value) => sum + value, 0), perDay: costPerDay },
    },
    lensCounts: (mine ?? global).lenses,
  };
}
