/**
 * What Admin reads to tune the persona guides (#4878): the planner's decisions
 * by persona and category, and the recent plans with the questions they asked.
 * Read-only, over the same period and rows as the Planner harness numbers
 * (`planner-metrics-repository.ts`): `[$1, $2)` on the first message's time.
 *
 * A decision's persona and category are those of the round-1 call the
 * decision's verdict was copied from. The verdict columns (outcome, reason,
 * task type, latency, model) are written from exactly one call's record,
 * whichever call `REPLACES_VERDICT` or a first-round retry let win
 * (`plan-decision-repository.ts`), so matching them picks that call without a
 * second copy of the rule: a raced start whose losing call came later never
 * lends its persona, its category or its question count. A row from before
 * personas, or whose verdict call failed, has none.
 *
 * The fragments are static strings: no input is interpolated.
 */

import type { PgPool } from "@/db/pool.ts";
import { DECISIONS, IN_PERIOD, num, numOrNull } from "./planner-metrics-repository.ts";

export type PlannerReviewQueryable = Pick<PgPool, "query">;

/**
 * The verdict call of decision `d`: its persona, category and how many
 * questions it asked. Matched on the verdict columns the call's record wrote,
 * compared as JSON so a malformed round or latency in one row never fails the
 * query (a non-numeric value simply does not match). When several calls match,
 * the writer's own rule picks: a first-round retry (attempt > 1) always becomes
 * the verdict, so the latest matching retry wins; among first attempts the
 * first writer keeps the verdict (`REPLACES_VERDICT` only replaces a call with
 * a different outcome), so the earliest matching one wins.
 */
const VERDICT_CALL = `
  LEFT JOIN LATERAL (
    SELECT call.r->>'persona' AS persona,
           call.r->>'category' AS category,
           CASE WHEN jsonb_typeof(call.r->'questions') = 'array' THEN jsonb_array_length(call.r->'questions') ELSE 0 END
             AS asked
      FROM jsonb_array_elements(d.rounds) WITH ORDINALITY AS call(r, n)
     WHERE call.r->'round' = '1'::jsonb
       AND call.r->>'outcome' = d.outcome
       AND call.r->>'reason' IS NOT DISTINCT FROM d.reason
       AND call.r->>'task_type' IS NOT DISTINCT FROM d.task_type
       AND call.r->'latency_ms' = to_jsonb(d.latency_ms)
       AND call.r->>'model' = d.model
     ORDER BY CASE WHEN call.r->'attempt' = '1'::jsonb THEN 1 ELSE 0 END,
              CASE WHEN call.r->'attempt' = '1'::jsonb THEN call.n ELSE -call.n END
     LIMIT 1
  ) v ON true`;

/**
 * Per persona and category: plans, questions asked (average and spread),
 * straight to build, built or skipped, and the median time to the first
 * question (the planner's own latency on decisions that asked).
 */
const BREAKDOWN_SQL = `
SELECT v.persona, v.category,
       count(*)::int AS plans,
       avg(COALESCE(v.asked, 0))::float8 AS avg_questions,
       count(*) FILTER (WHERE COALESCE(v.asked, 0) = 0)::int AS asked_none,
       count(*) FILTER (WHERE v.asked BETWEEN 1 AND 3)::int AS asked_few,
       count(*) FILTER (WHERE v.asked BETWEEN 4 AND 6)::int AS asked_some,
       count(*) FILTER (WHERE v.asked >= 7)::int AS asked_many,
       count(*) FILTER (WHERE d.outcome = 'complete')::int AS straight,
       count(*) FILTER (WHERE bp.outcome = 'build')::int AS builds,
       count(*) FILTER (WHERE bp.outcome = 'skip')::int AS skips,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY d.latency_ms)
         FILTER (WHERE d.outcome = 'questions') AS median_first_question_ms
  FROM ${DECISIONS}
  LEFT JOIN task_brief_plans bp ON bp.task_id = d.task_id
  ${VERDICT_CALL}
 WHERE ${IN_PERIOD}
 GROUP BY 1, 2
 ORDER BY 3 DESC, 1 NULLS LAST, 2 NULLS LAST`;

/** How much of a request the list shows. */
export const RECENT_PLAN_REQUEST_CHARS = 160;
/** How many recent plans the list shows. */
export const RECENT_PLANS_LIMIT = 20;

/** The latest decisions of the period, newest first, with their plan's request, rounds and outcome. */
const RECENT_PLANS_SQL = `
SELECT d.task_id, t.created_at, left(bp.prompt, ${RECENT_PLAN_REQUEST_CHARS}) AS request,
       length(bp.prompt) > ${RECENT_PLAN_REQUEST_CHARS} AS request_truncated,
       v.persona, v.category, d.outcome, d.task_type, bp.outcome AS plan_outcome, bp.rounds
  FROM ${DECISIONS}
  LEFT JOIN task_brief_plans bp ON bp.task_id = d.task_id
  ${VERDICT_CALL}
 WHERE ${IN_PERIOD}
 ORDER BY t.created_at DESC, d.task_id
 LIMIT ${RECENT_PLANS_LIMIT}`;

export interface PlannerBreakdownRow {
  persona: string | null;
  category: string | null;
  plans: number;
  avgQuestions: number | null;
  /** Plans by questions asked: none, 1–3, 4–6, 7 or more. */
  asked: [number, number, number, number];
  straight: number;
  builds: number;
  skips: number;
  medianFirstQuestionMs: number | null;
}

export interface RecentPlanRow {
  taskId: string;
  createdAt: string;
  /** The request, cut to `RECENT_PLAN_REQUEST_CHARS`; null when the task has no plan row. */
  request: string | null;
  requestTruncated: boolean;
  persona: string | null;
  category: string | null;
  outcome: string;
  taskType: string | null;
  /** `build`, `skip`, or null while the plan is open (or there is none). */
  planOutcome: string | null;
  /** The plan's stored rounds, unparsed: the codec reads them. */
  rounds: unknown;
}

export async function readPlannerBreakdownRows(
  pool: PlannerReviewQueryable,
  period: { from: string; to: string },
): Promise<PlannerBreakdownRow[]> {
  const result = await pool.query<Record<string, unknown>>(BREAKDOWN_SQL, [period.from, period.to]);
  return result.rows.map((row) => ({
    persona: typeof row.persona === "string" ? row.persona : null,
    category: typeof row.category === "string" ? row.category : null,
    plans: num(row.plans),
    avgQuestions: numOrNull(row.avg_questions),
    asked: [num(row.asked_none), num(row.asked_few), num(row.asked_some), num(row.asked_many)],
    straight: num(row.straight),
    builds: num(row.builds),
    skips: num(row.skips),
    medianFirstQuestionMs: numOrNull(row.median_first_question_ms),
  }));
}

export async function readRecentPlanRows(
  pool: PlannerReviewQueryable,
  period: { from: string; to: string },
): Promise<RecentPlanRow[]> {
  const result = await pool.query<Record<string, unknown>>(RECENT_PLANS_SQL, [period.from, period.to]);
  return result.rows.map((row) => ({
    taskId: String(row.task_id),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    request: typeof row.request === "string" ? row.request : null,
    requestTruncated: row.request_truncated === true,
    persona: typeof row.persona === "string" ? row.persona : null,
    category: typeof row.category === "string" ? row.category : null,
    outcome: String(row.outcome),
    taskType: typeof row.task_type === "string" ? row.task_type : null,
    planOutcome: typeof row.plan_outcome === "string" ? row.plan_outcome : null,
    rounds: row.rounds,
  }));
}
