/**
 * The planner's per-task call claim (migration 436, #4710): the only SQL on
 * `task_planner_claims`.
 *
 * Production runs several worker replicas, so "one planner call per task at a
 * time" must hold across them, before the model is called. A request claims
 * the task, calls the model, writes the plan, and releases the claim. A second
 * request for the same task, on any replica, finds the claim and calls no model:
 * an answer or a retry is refused, and a second start waits for the first one's
 * plan. The claim is a lease, so a worker that stopped mid-call never holds a
 * task for longer than one call could take.
 */

import { randomUUID } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { PLANNER_TRANSPORT_TIMEOUT_MS } from "./anthropic-planner-model.ts";

export type PlannerClaimQueryable = Pick<PgPool, "query">;

/** As long as one call may take, plus the plan's write after it. */
export const PLANNER_CLAIM_LEASE_MS = PLANNER_TRANSPORT_TIMEOUT_MS + 60_000;

/** Claims the task for one planner call. Returns the claim's id, or null when another call holds it. */
export async function claimPlannerCall(
  pool: PlannerClaimQueryable,
  taskId: string,
  leaseMs: number = PLANNER_CLAIM_LEASE_MS,
): Promise<string | null> {
  const result = await pool.query<{ claim_id: string }>(
    `INSERT INTO task_planner_claims (task_id, claim_id, expires_at)
     VALUES ($1, $2, now() + make_interval(secs => $3::double precision / 1000))
     ON CONFLICT (task_id) DO UPDATE SET claim_id = EXCLUDED.claim_id, expires_at = EXCLUDED.expires_at
       WHERE task_planner_claims.expires_at <= now()
     RETURNING claim_id`,
    [taskId, randomUUID(), leaseMs],
  );
  return result.rows[0]?.claim_id ?? null;
}

/** Releases this claim; a claim that already lapsed and was taken by another call is left alone. */
export async function releasePlannerCall(pool: PlannerClaimQueryable, taskId: string, claimId: string): Promise<void> {
  await pool.query("DELETE FROM task_planner_claims WHERE task_id = $1 AND claim_id = $2", [taskId, claimId]);
}

/** Whether a planner call holds the task right now. */
export async function plannerCallClaimed(pool: PlannerClaimQueryable, taskId: string): Promise<boolean> {
  const result = await pool.query("SELECT 1 FROM task_planner_claims WHERE task_id = $1 AND expires_at > now()", [
    taskId,
  ]);
  return (result.rowCount ?? result.rows.length) > 0;
}
