/**
 * The Admin "Planner harness" numbers (#4710): the only SQL that reads the
 * planner's tables for metrics. Every statement filters by the same period,
 * `[$1, $2)` on the first message's time, and buckets days in the zone `$3`.
 *
 * A decision is one first message the planner read. Its plan row (when it
 * opened one) says whether the person built or skipped; its `rounds` hold
 * every model call with its tokens and estimated cost. The first result is
 * the task's first assistant message after the first message.
 *
 * The first message's time is the task's `created_at`: the new-chat send
 * creates the task and then starts the planner, the planner's only caller.
 * The decision's own `created_at` is written after the first model call
 * answered, so it would leave the person's planning wait out of "first
 * message → first result" and move a request sent before midnight to the
 * next day.
 *
 * The fragments are static strings: no input is interpolated.
 */

import type { PgPool } from "@/db/pool.ts";

export type PlannerMetricsQueryable = Pick<PgPool, "query">;

export interface PlannerMetricsDayRow {
  day: string;
  planned: number;
  asked0: number;
  asked1: number;
  asked2: number;
  asked3: number;
  straight: number;
  failed: number;
  plans: number;
  builds: number;
  skips: number;
  adjusted: number;
  medianLatencyMs: number | null;
  spendUsd: number;
}

export interface PlannerMetricsRows {
  days: PlannerMetricsDayRow[];
  failuresByReason: Array<{ reason: string; calls: number }>;
  byTaskType: Array<{ taskType: string | null; planned: number; asked: number; straight: number }>;
  firstResult: Array<{ path: "planned" | "straight"; tasks: number; medianSeconds: number | null }>;
  /** The period's median planner latency (a median cannot be summed from the days'). */
  medianLatencyMs: number | null;
}

/** Every decision with its task, whose `created_at` is the first message's time. */
export const DECISIONS = "task_planner_decisions d JOIN tasks t ON t.id = d.task_id";
export const IN_PERIOD = "t.created_at >= $1::timestamptz AND t.created_at < $2::timestamptz";
const DAY = "(t.created_at AT TIME ZONE $3)::date";

/** One row per day of the period that had a decision. */
const DAYS_SQL = `
SELECT to_char(${DAY}, 'YYYY-MM-DD') AS day,
       count(*)::int AS planned,
       count(*) FILTER (WHERE d.outcome = 'complete')::int AS asked0,
       count(*) FILTER (WHERE d.outcome = 'questions' AND q.asked = 1)::int AS asked1,
       count(*) FILTER (WHERE d.outcome = 'questions' AND q.asked = 2)::int AS asked2,
       -- Three or more: the Admin tile's "3+" bucket (no per-round cap since #4876).
       count(*) FILTER (WHERE d.outcome = 'questions' AND q.asked >= 3)::int AS asked3,
       count(*) FILTER (WHERE d.outcome = 'complete')::int AS straight,
       count(*) FILTER (WHERE d.outcome = 'failed')::int AS failed,
       count(bp.task_id)::int AS plans,
       count(*) FILTER (WHERE bp.outcome = 'build')::int AS builds,
       count(*) FILTER (WHERE bp.outcome = 'skip')::int AS skips,
       count(*) FILTER (WHERE d.adjusted_count > 0)::int AS adjusted,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY d.latency_ms)
         FILTER (WHERE d.outcome <> 'failed') AS median_latency_ms,
       COALESCE(sum(c.cost), 0)::float8 AS spend_usd
  FROM ${DECISIONS}
  LEFT JOIN task_brief_plans bp ON bp.task_id = d.task_id
  LEFT JOIN LATERAL (
    -- The guard sits in the argument: Postgres evaluates it for every row, FILTER does not protect it.
    SELECT COALESCE(max(CASE WHEN jsonb_typeof(r->'questions') = 'array' THEN jsonb_array_length(r->'questions') ELSE 0 END)
             FILTER (WHERE r->'round' = '1'::jsonb), 0)::int AS asked
      FROM jsonb_array_elements(d.rounds) r
  ) q ON true
  LEFT JOIN LATERAL (
    SELECT sum((r->>'cost_usd')::numeric) AS cost
      FROM jsonb_array_elements(d.rounds) r
     WHERE jsonb_typeof(r->'cost_usd') = 'number'
  ) c ON true
 WHERE ${IN_PERIOD}
 GROUP BY ${DAY}
 ORDER BY 1`;

/** Every failed model call in the period, by reason (retries count: each one is a call). */
const FAILURES_SQL = `
SELECT r->>'reason' AS reason, count(*)::int AS calls
  FROM ${DECISIONS}, jsonb_array_elements(d.rounds) r
 WHERE ${IN_PERIOD} AND r->>'outcome' = 'failed' AND r->>'reason' IS NOT NULL
 GROUP BY 1
 ORDER BY 2 DESC, 1`;

/** The design task types the planner named (NULL: no design task type). */
const TASK_TYPES_SQL = `
SELECT d.task_type, count(*)::int AS planned,
       count(*) FILTER (WHERE d.outcome = 'questions')::int AS asked,
       count(*) FILTER (WHERE d.outcome = 'complete')::int AS straight
  FROM ${DECISIONS}
 WHERE ${IN_PERIOD}
 GROUP BY 1
 ORDER BY 2 DESC, 1 NULLS LAST`;

/**
 * From the first message to the first assistant message of the task, the
 * planner's own wait included: a request the planner asked about against one
 * that went straight to build.
 */
const FIRST_RESULT_SQL = `
SELECT CASE WHEN d.outcome = 'complete' THEN 'straight' ELSE 'planned' END AS path,
       count(fr.first_at)::int AS tasks,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM fr.first_at - t.created_at)) AS median_seconds
  FROM ${DECISIONS}
  LEFT JOIN LATERAL (
    SELECT min(am.created_at) AS first_at
      FROM agent_sessions s JOIN agent_messages am ON am.session_id = s.id
     WHERE s.task_id = d.task_id AND am.role = 'assistant' AND am.message_type = 'message'
       AND am.created_at >= t.created_at
  ) fr ON true
 WHERE ${IN_PERIOD} AND d.outcome IN ('questions', 'complete') AND fr.first_at IS NOT NULL
 GROUP BY 1
 ORDER BY 1`;

const LATENCY_SQL = `
SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY d.latency_ms) AS median_latency_ms
  FROM ${DECISIONS}
 WHERE ${IN_PERIOD} AND d.outcome <> 'failed'`;

export function num(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function readPlannerMetricsRows(
  pool: PlannerMetricsQueryable,
  period: { from: string; to: string; tz: string },
): Promise<PlannerMetricsRows> {
  const params = [period.from, period.to, period.tz];
  const [days, failures, taskTypes, firstResult, latency] = await Promise.all([
    pool.query<Record<string, unknown>>(DAYS_SQL, params),
    pool.query<{ reason: string; calls: number }>(FAILURES_SQL, params.slice(0, 2)),
    pool.query<{ task_type: string | null; planned: number; asked: number; straight: number }>(
      TASK_TYPES_SQL,
      params.slice(0, 2),
    ),
    pool.query<{ path: "planned" | "straight"; tasks: number; median_seconds: unknown }>(
      FIRST_RESULT_SQL,
      params.slice(0, 2),
    ),
    pool.query<{ median_latency_ms: unknown }>(LATENCY_SQL, params.slice(0, 2)),
  ]);
  return {
    days: days.rows.map((row) => ({
      day: String(row.day),
      planned: num(row.planned),
      asked0: num(row.asked0),
      asked1: num(row.asked1),
      asked2: num(row.asked2),
      asked3: num(row.asked3),
      straight: num(row.straight),
      failed: num(row.failed),
      plans: num(row.plans),
      builds: num(row.builds),
      skips: num(row.skips),
      adjusted: num(row.adjusted),
      medianLatencyMs: numOrNull(row.median_latency_ms),
      spendUsd: num(row.spend_usd),
    })),
    failuresByReason: failures.rows.map((row) => ({ reason: row.reason, calls: num(row.calls) })),
    byTaskType: taskTypes.rows.map((row) => ({
      taskType: row.task_type,
      planned: num(row.planned),
      asked: num(row.asked),
      straight: num(row.straight),
    })),
    firstResult: firstResult.rows.map((row) => ({
      path: row.path,
      tasks: num(row.tasks),
      medianSeconds: numOrNull(row.median_seconds),
    })),
    medianLatencyMs: numOrNull(latency.rows[0]?.median_latency_ms),
  };
}
