/**
 * Per-day, per-model cost breakdown for the admin "Daily Cost" chart tooltip.
 *
 * The daily totals query already returns one row per day (token/image/video
 * split). This adds a second `(date, model)` aggregation and nests it onto each
 * day so hovering a column can show which model cost how much that day.
 */

import { buildWhereClause, type UsageWindowFilters } from "./usage-filters.ts";

export interface DailyModelCost {
  model: string;
  cost_usd: number;
}

export interface DailyModelRow {
  // The pg driver returns a `DATE` column as a JS Date, not a string.
  date: string | Date;
  model: string;
  cost_usd: string;
}

/**
 * Both values are closed, server-owned SQL identifiers. The provider basis is
 * for operational analytics; the studio-billable basis is for credit spend.
 */
export type UsageCostColumn = "cost_usd" | "studio_billable_cost_usd";

export function buildDailyModelSql(
  filters: UsageWindowFilters,
  costColumn: UsageCostColumn = "cost_usd",
): { sql: string; params: unknown[] } {
  const { clause, params } = buildWhereClause(filters, 0);
  const sql = `SELECT
      DATE(ur.recorded_at) AS date,
      ur.model AS model,
      COALESCE(SUM(ur.${costColumn}), 0) AS cost_usd
    FROM usage_records ur
    ${clause}
    GROUP BY DATE(ur.recorded_at), ur.model
    ORDER BY date DESC, cost_usd DESC`;
  return { sql, params };
}

/** `YYYY-MM-DD` key. The pg driver hands back `DATE()` columns as JS Date objects
 * (not strings), so normalize both shapes. Local Y-M-D — not `toISOString()` —
 * avoids a UTC tz shift moving a date-only value to the previous day; both the
 * daily rows and the model rows come from the same driver, so keys align. */
function dateKey(date: string | Date): string {
  if (date instanceof Date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
  return date.slice(0, 10);
}

/**
 * Attach a per-model cost breakdown (sorted desc by cost) to each day. Model
 * rows for days absent from `days` are ignored — the daily query caps to the 90
 * most-recent days and only those are charted. Pure; does not mutate inputs.
 */
export function attachModelsToDaily<D extends { date: string | Date }>(
  days: D[],
  modelRows: DailyModelRow[],
): (D & { models: DailyModelCost[] })[] {
  const byDate = new Map<string, DailyModelCost[]>();
  for (const row of modelRows) {
    const key = dateKey(row.date);
    const list = byDate.get(key) ?? [];
    list.push({ model: row.model, cost_usd: parseFloat(row.cost_usd) });
    byDate.set(key, list);
  }
  return days.map((day) => ({
    ...day,
    models: (byDate.get(dateKey(day.date)) ?? []).slice().sort((a, b) => b.cost_usd - a.cost_usd),
  }));
}
