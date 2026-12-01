/**
 * Read the Admin "Planner harness" metrics for a period (#4710).
 *
 * Per day: first messages the planner read, how many questions it asked
 * (0/1/2/3), straight-to-build, failures, plans built or skipped, briefs
 * adjusted, median latency and Awesomic's planner spend; and for the period:
 * the same totals with their rates, failed calls by reason, the design task
 * types, the time from the first message to the first result, and Admin's
 * review of what was asked: by persona and category, and the recent plans
 * (`read-planner-review.ts`, #4878).
 */

import {
  type PlannerMetricsDayRow,
  type PlannerMetricsQueryable,
  readPlannerMetricsRows,
} from "../infra/planner-metrics-repository.ts";
import { type PlannerBreakdown, type RecentPlan, readPlannerReview } from "./read-planner-review.ts";

export type PlannerMetricsDay = PlannerMetricsDayRow;

export interface PlannerMetricsTotals {
  planned: number;
  asked: [number, number, number, number];
  straight: number;
  failed: number;
  plans: number;
  builds: number;
  skips: number;
  adjusted: number;
  spendUsd: number;
  medianLatencyMs: number | null;
  /** Straight-to-build over every first message read. */
  straightRate: number | null;
  /** Skip over the plans the person built or skipped. */
  skipRate: number | null;
  /** Briefs adjusted over the plans that asked questions. */
  adjustRate: number | null;
  /** Failed over every first message read. */
  failureRate: number | null;
}

export interface PlannerMetrics {
  period: { from: string; to: string; tz: string };
  days: PlannerMetricsDay[];
  totals: PlannerMetricsTotals;
  failuresByReason: Array<{ reason: string; calls: number }>;
  byTaskType: Array<{ taskType: string | null; planned: number; asked: number; straight: number }>;
  breakdown: PlannerBreakdown[];
  recentPlans: RecentPlan[];
  firstResult: Array<{ path: "planned" | "straight"; tasks: number; medianSeconds: number | null }>;
}

function rate(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((part / whole) * 1000) / 1000 : null;
}

function sum(days: readonly PlannerMetricsDay[], pick: (day: PlannerMetricsDay) => number): number {
  return days.reduce((total, day) => total + pick(day), 0);
}

export async function readPlannerMetrics(
  pool: PlannerMetricsQueryable,
  period: { from: string; to: string; tz: string },
): Promise<PlannerMetrics> {
  const [rows, review] = await Promise.all([readPlannerMetricsRows(pool, period), readPlannerReview(pool, period)]);
  const { days } = rows;
  const planned = sum(days, (day) => day.planned);
  const straight = sum(days, (day) => day.straight);
  const failed = sum(days, (day) => day.failed);
  const builds = sum(days, (day) => day.builds);
  const skips = sum(days, (day) => day.skips);
  const adjusted = sum(days, (day) => day.adjusted);
  const askedPlans = sum(days, (day) => day.asked1 + day.asked2 + day.asked3);
  return {
    period,
    days,
    totals: {
      planned,
      asked: [
        sum(days, (day) => day.asked0),
        sum(days, (day) => day.asked1),
        sum(days, (day) => day.asked2),
        sum(days, (day) => day.asked3),
      ],
      straight,
      failed,
      plans: sum(days, (day) => day.plans),
      builds,
      skips,
      adjusted,
      // Rounded to the micro-dollar the costs are estimated at.
      spendUsd: Math.round(sum(days, (day) => day.spendUsd) * 1_000_000) / 1_000_000,
      medianLatencyMs: rows.medianLatencyMs,
      straightRate: rate(straight, planned),
      skipRate: rate(skips, builds + skips),
      adjustRate: rate(adjusted, askedPlans),
      failureRate: rate(failed, planned),
    },
    failuresByReason: rows.failuresByReason,
    byTaskType: rows.byTaskType,
    breakdown: review.breakdown,
    recentPlans: review.recentPlans,
    firstResult: rows.firstResult,
  };
}
