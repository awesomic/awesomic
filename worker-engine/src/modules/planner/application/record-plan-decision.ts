/**
 * Record what the planner decided for one round (#4715).
 *
 * The first call inserts the task's decision; a retry or a follow-up appends to
 * it. The record feeds the metrics and the planner's billing, but it never
 * blocks the person: a write that fails is logged (with no words of the
 * request) and the plan goes on.
 */

import { createLogger } from "@/shared/logger.ts";
import type { PlanRoundRecord } from "../domain/decision.ts";
import {
  appendPlanDecisionRound,
  insertPlanDecision,
  type PlanDecisionOwner,
  type PlanDecisionQueryable,
} from "../infra/plan-decision-repository.ts";

const log = createLogger("planner");

/** Returns whether the record was written. */
export async function recordPlanDecision(
  pool: PlanDecisionQueryable,
  owner: PlanDecisionOwner,
  record: PlanRoundRecord,
): Promise<boolean> {
  try {
    if (record.round === 1 && record.attempt === 1) return await insertPlanDecision(pool, owner, record);
    const appended = await appendPlanDecisionRound(pool, owner.taskId, record);
    // A plan opened before decisions were recorded has no row to append to.
    if (!appended) log.info("planner round not recorded", { task_id: owner.taskId, round: record.round });
    return appended;
  } catch (error) {
    log.warn("planner decision not recorded", {
      task_id: owner.taskId,
      round: record.round,
      attempt: record.attempt,
      error_kind: error instanceof Error ? error.name : typeof error,
    });
    return false;
  }
}
