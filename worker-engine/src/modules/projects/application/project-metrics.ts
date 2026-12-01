import { PROJECT_COST_WINDOW_DAYS, type ProjectLens, type ProjectSearchFilters } from "../domain/project.ts";
import {
  countProjectsByLens,
  type DailySeries,
  type ProjectQueryable,
  readProjectsCostPerDay,
  readProjectsCreatedPerDay,
  readProjectsFailingPerDay,
} from "../infra/project-repository.ts";

const DAY_MS = 86_400_000;

export interface ProjectMetrics {
  /** The UTC days the series cover, oldest first, ending today. */
  days: string[];
  cards: {
    active: { count: number };
    /** Active projects created in the last `days`, with how many were created on each. */
    created: { count: number; perDay: number[] };
    /** Active projects with a stuck task. */
    stuck: { count: number };
    /** Active projects with a failed session in the last 24 hours, with how many had one on each of `days`. */
    failing: { count: number; perDay: number[] };
    /** AI cost over the last `PROJECT_COST_WINDOW_DAYS` days, in USD, with each day's. */
    cost: { totalUsd: number; perDay: number[] };
  };
  /** How many projects each lens holds under the caller's filters: the list for `lens=<id>` has this total. */
  lensCounts: Record<ProjectLens, number>;
}

const DEFAULTS: ProjectSearchFilters = { query: null, teamId: null, ownerUserId: null, status: "active" };

const isDefault = (filters: ProjectSearchFilters) =>
  filters.query === null && filters.teamId === null && filters.ownerUserId === null && filters.status === "active";

const perDay = (days: string[], series: DailySeries) => days.map((day) => series.get(day) ?? 0);

/**
 * The Projects page's numbers: the metric cards (all active projects, whatever the list's filters) and the
 * lens chips' counts (under the list's filters). Every count is `countProjectsByLens`: the lens as a filter,
 * the very condition `searchProjectsPage` applies for `lens=<id>`, so a chip and its list cannot disagree.
 */
export async function readProjectMetrics(
  db: ProjectQueryable,
  filters: ProjectSearchFilters,
  stuckBriefMinutes: number,
  now: Date = new Date(),
): Promise<ProjectMetrics> {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const from = new Date(today - (PROJECT_COST_WINDOW_DAYS - 1) * DAY_MS);
  const days = Array.from({ length: PROJECT_COST_WINDOW_DAYS }, (_, index) =>
    new Date(from.getTime() + index * DAY_MS).toISOString().slice(0, 10),
  );
  // At most two connections at a time: the one or two count statements (every lens and the total in one each),
  // then the three daily series one after another. The page asks again on every pause in typing and an aborted
  // fetch does not cancel the server's queries, so one request must not be able to drain the worker's pool.
  const [global, mine] = await Promise.all([
    countProjectsByLens(db, DEFAULTS, stuckBriefMinutes),
    isDefault(filters) ? null : countProjectsByLens(db, filters, stuckBriefMinutes),
  ]);
  const created = await readProjectsCreatedPerDay(db, from);
  const failing = await readProjectsFailingPerDay(db, from);
  const cost = await readProjectsCostPerDay(db, from);
  const createdPerDay = perDay(days, created);
  const costPerDay = perDay(days, cost);
  return {
    days,
    cards: {
      active: { count: global.total },
      created: { count: createdPerDay.reduce((sum, value) => sum + value, 0), perDay: createdPerDay },
      stuck: { count: global.lenses.stuck },
      failing: { count: global.lenses.failing, perDay: perDay(days, failing) },
      cost: { totalUsd: costPerDay.reduce((sum, value) => sum + value, 0), perDay: costPerDay },
    },
    lensCounts: (mine ?? global).lenses,
  };
}
