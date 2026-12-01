/**
 * The planner's decisions (migration 436): one row per task whose first message
 * reached the planner, and the only SQL on `task_planner_decisions`.
 *
 * The first call inserts the row; every later call (a retry, the follow-up)
 * appends to `rounds`. Every call that reached the model is recorded — a start
 * that lost the race to another one and a call the person left mid-way
 * (`cancelled`) included — so the row's spend is every token Awesomic paid
 * for. The row's verdict is the call that matches the plan the person sees: a
 * losing start never overwrites it, and a cancelled call never sets it.
 */

import type { PgPool } from "@/db/pool.ts";
import { estimateTokenCostUsd } from "@/monitoring/cost-aggregator.ts";
import type { PlanRoundRecord } from "../domain/decision.ts";
import { PLANNER_CATEGORIES, type PlannerTaskCategory } from "../domain/personas.ts";

export type PlanDecisionQueryable = Pick<PgPool, "query">;

export interface PlanDecisionOwner {
  taskId: string;
  userId: string;
  teamId: string | null;
}

/** One call as `rounds` stores it: snake_case, topics and layers only. */
function storedRound(record: PlanRoundRecord): Record<string, unknown> {
  return {
    round: record.round,
    attempt: record.attempt,
    outcome: record.outcome,
    reason: record.reason,
    task_type: record.taskType,
    category: record.category,
    persona: record.persona,
    model: record.model,
    latency_ms: record.latencyMs,
    input_tokens: record.usage?.inputTokens ?? null,
    output_tokens: record.usage?.outputTokens ?? null,
    // Cache writes and reads of the fixed system prompt (#4877); absent when the response had none.
    ...(record.usage?.cacheCreationInputTokens !== undefined
      ? { cache_creation_input_tokens: record.usage.cacheCreationInputTokens }
      : {}),
    ...(record.usage?.cacheReadInputTokens !== undefined
      ? { cache_read_input_tokens: record.usage.cacheReadInputTokens }
      : {}),
    // Awesomic's own spend, estimated from the pricing table like any token row.
    cost_usd: record.usage ? estimateTokenCostUsd(record.model, record.usage) : null,
    questions: record.questions.map((question) => ({
      id: question.id,
      topic: question.topic,
      layer: question.layer,
    })),
  };
}

/** Whether a first-round call replaces the verdict already on the row (see `insertPlanDecision`). */
const REPLACES_VERDICT = `(EXCLUDED.reason IS DISTINCT FROM 'cancelled'
  AND (task_planner_decisions.reason = 'cancelled'
    OR (EXCLUDED.outcome IN ('questions', 'failed') AND task_planner_decisions.outcome NOT IN ('questions', 'failed'))))`;

/**
 * Records a first-round call. A task that already has a decision keeps it and
 * gains this call's round (its tokens are spend too). The verdict changes only
 * when this call opened a plan (`questions` or `failed`) over a decision that
 * did not, or when the decision there was a cancelled call: so the row always
 * matches the plan the person sees. A cancelled call never sets the verdict
 * of an existing row.
 */
export async function insertPlanDecision(
  pool: PlanDecisionQueryable,
  owner: PlanDecisionOwner,
  record: PlanRoundRecord,
): Promise<boolean> {
  const result = await pool.query(
    `INSERT INTO task_planner_decisions
       (task_id, user_id, team_id, model, outcome, reason, task_type, intent, latency_ms, rounds, plan_steps)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, jsonb_build_array($10::jsonb), $11::jsonb)
     ON CONFLICT (task_id) DO UPDATE SET
       rounds = task_planner_decisions.rounds || EXCLUDED.rounds,
       model = CASE WHEN ${REPLACES_VERDICT} THEN EXCLUDED.model ELSE task_planner_decisions.model END,
       outcome = CASE WHEN ${REPLACES_VERDICT} THEN EXCLUDED.outcome ELSE task_planner_decisions.outcome END,
       reason = CASE WHEN ${REPLACES_VERDICT} THEN EXCLUDED.reason ELSE task_planner_decisions.reason END,
       task_type = CASE WHEN ${REPLACES_VERDICT} THEN EXCLUDED.task_type ELSE task_planner_decisions.task_type END,
       intent = CASE WHEN ${REPLACES_VERDICT} THEN EXCLUDED.intent ELSE task_planner_decisions.intent END,
       latency_ms = CASE WHEN ${REPLACES_VERDICT} THEN EXCLUDED.latency_ms ELSE task_planner_decisions.latency_ms END,
       plan_steps = CASE WHEN ${REPLACES_VERDICT} THEN EXCLUDED.plan_steps ELSE task_planner_decisions.plan_steps END,
       updated_at = now()`,
    [
      owner.taskId,
      owner.userId,
      owner.teamId,
      record.model,
      record.outcome,
      record.reason,
      record.taskType,
      record.intent,
      record.latencyMs,
      JSON.stringify(storedRound(record)),
      JSON.stringify(record.planSteps),
    ],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Appends a later call: a retry of a failed round or the follow-up. A retry of
 * the first round also becomes the first message's verdict, so the metrics
 * read how the request was finally planned. Returns false when the task has no
 * decision or already has this call.
 */
/** A retry of the first round becomes the verdict, unless the person left it mid-way. */
const FIRST_ROUND_VERDICT = "($3::int = 1 AND $6::text IS DISTINCT FROM 'cancelled')";

export async function appendPlanDecisionRound(
  pool: PlanDecisionQueryable,
  taskId: string,
  record: PlanRoundRecord,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE task_planner_decisions
        SET rounds = rounds || jsonb_build_array($2::jsonb),
            outcome = CASE WHEN ${FIRST_ROUND_VERDICT} THEN $5 ELSE outcome END,
            reason = CASE WHEN ${FIRST_ROUND_VERDICT} THEN $6 ELSE reason END,
            task_type = CASE WHEN ${FIRST_ROUND_VERDICT} THEN $7 ELSE task_type END,
            intent = CASE WHEN ${FIRST_ROUND_VERDICT} THEN $8 ELSE intent END,
            latency_ms = CASE WHEN ${FIRST_ROUND_VERDICT} THEN $9 ELSE latency_ms END,
            -- The latest call that wrote a plan is the plan the person sees.
            plan_steps = CASE WHEN jsonb_array_length($10::jsonb) > 0 THEN $10::jsonb ELSE plan_steps END,
            updated_at = now()
      WHERE task_id = $1
        AND NOT rounds @> jsonb_build_array(jsonb_build_object('round', $3::int, 'attempt', $4::int))`,
    [
      taskId,
      JSON.stringify(storedRound(record)),
      record.round,
      record.attempt,
      record.outcome,
      record.reason,
      record.taskType,
      record.intent,
      record.latencyMs,
      JSON.stringify(record.planSteps),
    ],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Counts one "Adjust answers" on the task's brief. Returns false when the task has no decision. */
export async function countPlanAdjustment(pool: PlanDecisionQueryable, taskId: string): Promise<boolean> {
  const result = await pool.query(
    "UPDATE task_planner_decisions SET adjusted_count = adjusted_count + 1, updated_at = now() WHERE task_id = $1",
    [taskId],
  );
  return (result.rowCount ?? 0) > 0;
}

/** What the person is shown of the planner's decision: how it went, how long it took, and its plan. */
export interface PlannerDecisionView {
  outcome: string;
  reason: string | null;
  taskType: string | null;
  latencyMs: number;
  intent: string | null;
  planSteps: string[];
  /** Questions the first round asked. */
  questionsAsked: number;
}

export async function readPlanDecision(
  pool: PlanDecisionQueryable,
  taskId: string,
): Promise<PlannerDecisionView | null> {
  const result = await pool.query<{
    outcome: string;
    reason: string | null;
    task_type: string | null;
    latency_ms: number;
    intent: string | null;
    plan_steps: unknown;
    questions_asked: number;
  }>(
    `SELECT outcome, reason, task_type, latency_ms, intent, plan_steps,
            COALESCE((SELECT jsonb_array_length(r->'questions') FROM jsonb_array_elements(rounds) r
                       WHERE (r->>'round')::int = 1 AND r->>'outcome' = 'questions' LIMIT 1), 0)::int AS questions_asked
       FROM task_planner_decisions WHERE task_id = $1`,
    [taskId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const steps = typeof row.plan_steps === "string" ? (JSON.parse(row.plan_steps) as unknown) : row.plan_steps;
  return {
    outcome: row.outcome,
    reason: row.reason,
    taskType: row.task_type,
    latencyMs: row.latency_ms,
    intent: row.intent,
    planSteps: Array.isArray(steps) ? steps.filter((step): step is string => typeof step === "string") : [],
    questionsAsked: row.questions_asked,
  };
}

/** How many calls the task's decision already holds for a round (0 when it has none). */
export async function countPlanDecisionCalls(
  pool: PlanDecisionQueryable,
  taskId: string,
  round: number,
): Promise<number> {
  const result = await pool.query<{ calls: number }>(
    `SELECT COUNT(*)::int AS calls
       FROM task_planner_decisions d, jsonb_array_elements(d.rounds) AS call
      WHERE d.task_id = $1 AND (call->>'round')::int = $2`,
    [taskId, round],
  );
  return result.rows[0]?.calls ?? 0;
}

/**
 * The task category the planner triaged the task's first message into (the round-1 call's
 * `category`, #4877), or null: no decision, a failed call, `not_a_task`, or a value outside
 * the closed list.
 */
export async function readPlanDecisionCategory(
  pool: PlanDecisionQueryable,
  taskId: string,
): Promise<PlannerTaskCategory | null> {
  const result = await pool.query<{ category: string | null }>(
    `SELECT (SELECT r->>'category' FROM jsonb_array_elements(rounds) r
              WHERE (r->>'round')::int = 1 AND r->>'category' IS NOT NULL LIMIT 1) AS category
       FROM task_planner_decisions WHERE task_id = $1`,
    [taskId],
  );
  const category = result.rows[0]?.category ?? null;
  return PLANNER_CATEGORIES.some((known) => known.id === category) ? (category as PlannerTaskCategory) : null;
}
