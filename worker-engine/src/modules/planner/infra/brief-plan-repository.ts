/**
 * The plan store (AWE-242, moved into the planner module by #4715): one row
 * per task in `task_brief_plans`, and the only SQL on that table in this
 * module (the stored shape is `brief-plan-codec.ts`).
 *
 * Two owners, one column each:
 *   - the plan columns (the rounds, the status, the brief) are written by
 *     `insertBriefPlan` and `saveBriefPlan`, and `saveBriefPlan` only lands
 *     while the row still has the status and the version the caller read;
 *   - the brand column is written by `insertBriefPlan` (the brand the plan
 *     opens with) and afterwards only by `saveBriefBrand`, `landBriefBrandLookup` and
 *     `changeBriefBrand`. The lookup runs in the background while the
 *     client keeps answering, so a plan write must never carry the brand: it
 *     would put a found brand back to `looking`.
 */

import type { PgPool } from "@/db/pool.ts";
import type { BriefBrandState, BriefPlan, BriefPlanStatus, BriefRound } from "@/shared/types/brief-plan.ts";
import {
  type BrandResult,
  fromRow,
  type PlanRow,
  storedBrand,
  storedRound,
  toStoredBrand,
  toStoredBrandResult,
  toStoredRound,
} from "./brief-plan-codec.ts";

const PLAN_COLUMNS =
  "task_id, user_id, team_id, prompt, model_id, deliverable, status, rounds, summary, brand, submission_context, outcome, build_message_id, planner_error, created_at, updated_at, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS updated_at_version";

/**
 * The store only ever runs one statement, so a pool or a single connection
 * serves it. A test needs the connection: a route that shows a viewer their
 * own time zone leaves that zone on the pooled connection, and the plan's
 * version has to read the same either way.
 */
export type BriefPlanQueryable = Pick<PgPool, "query">;

export async function readBriefPlan(pool: BriefPlanQueryable, taskId: string): Promise<BriefPlan | null> {
  const { rows } = await pool.query<PlanRow>(`SELECT ${PLAN_COLUMNS} FROM task_brief_plans WHERE task_id = $1`, [
    taskId,
  ]);
  return rows[0] ? fromRow(rows[0]) : null;
}

export async function insertBriefPlan(
  pool: BriefPlanQueryable,
  input: {
    taskId: string;
    userId: string;
    teamId: string | null;
    prompt: string;
    modelId: string | null;
    /** The brand the plan opens with, written with the plan (AWE-244). */
    brand?: BriefBrandState | null;
    /** Written once, with the plan: no later plan write touches it. */
    submissionContext?: Record<string, unknown> | null;
    /** The state the plan is written in: `planning` with a round, or `ready`. */
    status: BriefPlanStatus;
    /** The rounds the plan opens with. A plan with no round is not a plan. */
    rounds?: BriefRound[];
    deliverable?: string | null;
    summary?: string | null;
    plannerError?: string | null;
  },
): Promise<{ plan: BriefPlan; inserted: boolean }> {
  // Two starts at once (a double-click, two tabs) must not race on the primary
  // key: the second insert returns the plan the first one wrote, so the caller
  // answers with the plan that exists rather than a server error. `inserted`
  // says which one it was, so the caller does not plan a second time over a
  // plan another request already planned.
  const { rows } = await pool.query<PlanRow & { inserted: boolean }>(
    `INSERT INTO task_brief_plans (task_id, user_id, team_id, prompt, model_id, brand, status, rounds, deliverable, summary, planner_error, submission_context)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9, $10, $11, $12::jsonb)
     ON CONFLICT (task_id) DO UPDATE SET task_id = EXCLUDED.task_id
     RETURNING ${PLAN_COLUMNS}, (xmax = 0) AS inserted`,
    [
      input.taskId,
      input.userId,
      input.teamId,
      input.prompt,
      input.modelId,
      input.brand ? JSON.stringify(toStoredBrand(input.brand)) : null,
      input.status,
      JSON.stringify((input.rounds ?? []).map(toStoredRound)),
      input.deliverable ?? null,
      input.summary ?? null,
      input.plannerError ?? null,
      input.submissionContext ? JSON.stringify(input.submissionContext) : null,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error("the brief plan was not written");
  return { plan: fromRow(row), inserted: row.inserted === true };
}

/**
 * Writes the plan's mutable state. The prompt and its owner never change.
 *
 * The brand is NOT part of this write: it lands asynchronously, while the
 * client keeps answering, and a plan write carries the snapshot it read. A
 * brand that rode along with it would put a stale round back on the plan, or
 * put a found brand back to `looking`. The brand has its own writer.
 *
 * `expectedStatus` is the status the caller read. The write lands only while
 * the stored row still has that status, so a late answer cannot drag a plan
 * that already built back to `planning` and lose its message id. A row that
 * moved on answers with a conflict instead of overwriting it.
 *
 * `expectedUpdatedAt` is the row's own timestamp as the caller read it. Two
 * writes that both expect `planning` would otherwise both land, and the second
 * would drop the first's answers; the timestamp tells them apart. It is
 * compared as the same UTC text the read produced, so a connection that
 * carries another time zone still matches its own read.
 */
export async function saveBriefPlan(
  pool: BriefPlanQueryable,
  plan: BriefPlan,
  expectedStatus?: BriefPlanStatus,
  expectedUpdatedAt?: string,
): Promise<BriefPlan> {
  const { rows } = await pool.query<PlanRow>(
    `UPDATE task_brief_plans
        SET model_id = $2,
            deliverable = $3,
            status = $4,
            rounds = $5::jsonb,
            summary = $6,
            outcome = $7,
            build_message_id = $8,
            planner_error = $9,
            updated_at = now()
      WHERE task_id = $1
        AND ($10::text IS NULL OR status = $10::text)
        AND ($11::text IS NULL OR to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') = $11::text)
      RETURNING ${PLAN_COLUMNS}`,
    [
      plan.taskId,
      plan.modelId,
      plan.deliverable,
      plan.status,
      JSON.stringify(plan.rounds.map(toStoredRound)),
      plan.summary,
      plan.outcome,
      plan.buildMessageId,
      plan.plannerError,
      expectedStatus ?? null,
      expectedUpdatedAt ?? null,
    ],
  );
  const row = rows[0];
  if (!row) throw new BriefPlanConflictError(plan.taskId);
  return fromRow(row);
}

/**
 * Writes the brand's result onto the plan, and only that (AWE-244).
 *
 * The lookup runs in the background while the client keeps answering, so the
 * brand write must never touch the round the client just answered. It writes
 * the one column it owns and leaves every other column as it is. The sites
 * and the lookup's identity stored beside the result stay as they are.
 *
 * It does not move `updated_at` either. That column is the plan's version,
 * and the plan's writes are the ones that compare it: a brand that landed
 * between a build's read and its write must not make the plan's own write
 * look stale, or the build would be refused for a brand it never asked
 * about.
 */
export async function saveBriefBrand(pool: BriefPlanQueryable, taskId: string, brand: BrandResult): Promise<void> {
  await pool.query("UPDATE task_brief_plans SET brand = COALESCE(brand, '{}'::jsonb) || $2::jsonb WHERE task_id = $1", [
    taskId,
    JSON.stringify(toStoredBrandResult(brand)),
  ]);
}

/**
 * Lands a lookup's result over the `looking` it answers, and nothing else.
 *
 * The result is bound to the site it was started for (#4462): it lands only
 * while that site is still the plan's selected one, so a late result for site
 * A never overwrites a later selection of site B. It never lands over a found
 * or saved brand, and never on a plan whose build has started: a brief that
 * went out is not changed by a lookup that finished after it.
 */
export async function landBriefBrandLookup(
  pool: BriefPlanQueryable,
  taskId: string,
  lookupUrl: string,
  brand: BrandResult,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE task_brief_plans
        SET brand = COALESCE(brand, '{}'::jsonb) || $2::jsonb
      WHERE task_id = $1
        AND status IN ('planning', 'ready')
        AND brand->>'status' = 'looking'
        AND (brand->>'lookup_url' = $3 OR brand->>'lookup_url' IS NULL)`,
    [taskId, JSON.stringify(toStoredBrandResult(brand)), lookupUrl],
  );
  return (result.rowCount ?? 0) > 0;
}

/** What a change to the plan's brand decides, as `site-intent.ts` returns it. */
export interface BriefBrandChange {
  brand: BriefBrandState;
  /** The site whose lookup the caller starts once the change has landed. */
  startUrl: string | null;
}

/**
 * Changes the brand column from what it holds now, atomically.
 *
 * `decide` is pure and sees the brand as it is stored; the write lands only
 * while the column still holds exactly that, so two requests that name sites
 * at once, a lookup that lands in between and a confirmation all end in one
 * consistent brand. A write that lost the race decides again from the new
 * state, so a lookup is started by exactly one of them. Only a plan still
 * `planning` or `ready` is changed: a plan that is building or built is not.
 *
 * Answers null when nothing was written (the plan is gone, is past Ready, or
 * `decide` had nothing to change).
 */
export async function changeBriefBrand(
  pool: BriefPlanQueryable,
  taskId: string,
  decide: (current: BriefBrandState | null, teamId: string | null) => BriefBrandChange | null,
): Promise<{ brand: BriefBrandState; startUrl: string | null } | null> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { rows } = await pool.query<{ brand: unknown; team_id: string | null; status: BriefPlanStatus }>(
      "SELECT brand, team_id, status FROM task_brief_plans WHERE task_id = $1",
      [taskId],
    );
    const row = rows[0];
    if (!row || (row.status !== "planning" && row.status !== "ready")) return null;
    const change = decide(storedBrand(row.brand, row.team_id), row.team_id);
    if (!change) return null;
    const written = await pool.query(
      `UPDATE task_brief_plans
          SET brand = $2::jsonb
        WHERE task_id = $1
          AND status IN ('planning', 'ready')
          AND brand IS NOT DISTINCT FROM $3::jsonb`,
      [taskId, JSON.stringify(toStoredBrand(change.brand)), row.brand === null ? null : JSON.stringify(row.brand)],
    );
    if ((written.rowCount ?? 0) > 0) return change;
  }
  throw new BriefPlanConflictError(taskId);
}

/** The stored plan moved on since the caller read it. */
export class BriefPlanConflictError extends Error {
  constructor(taskId: string) {
    super(`the brief plan for ${taskId} changed while it was being written`);
    this.name = "BriefPlanConflictError";
  }
}

/** One open plan, as the task lists read it: its status, rounds and stored context. */
export interface OpenBriefPlanRow {
  taskId: string;
  status: BriefPlanStatus;
  rounds: BriefRound[];
  submissionContext: unknown;
}

/**
 * The plans among these tasks whose status is one of `statuses`, in one
 * query over the plan's primary key (moved from `planning-progress.ts`).
 */
export async function readBriefPlansByStatus(
  pool: BriefPlanQueryable,
  taskIds: readonly string[],
  statuses: readonly BriefPlanStatus[],
): Promise<OpenBriefPlanRow[]> {
  if (taskIds.length === 0) return [];
  const { rows } = await pool.query<{
    task_id: string;
    status: BriefPlanStatus;
    rounds: unknown;
    submission_context: unknown;
  }>(
    `SELECT task_id, status, rounds, submission_context FROM task_brief_plans
      WHERE task_id = ANY($1::uuid[]) AND status = ANY($2::text[])`,
    [[...taskIds], [...statuses]],
  );
  return rows.map((row) => ({
    taskId: row.task_id,
    status: row.status,
    rounds: Array.isArray(row.rounds)
      ? row.rounds.map((round) => storedRound(round)).filter((round): round is BriefRound => round !== null)
      : [],
    submissionContext: row.submission_context,
  }));
}
