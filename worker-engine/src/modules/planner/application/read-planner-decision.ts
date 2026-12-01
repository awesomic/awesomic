/**
 * What the person is shown of the planner's decision on a task (#4710): how it
 * went, how long it took, the task type and "The plan". Read for the brief and
 * for a request that went straight to build, which has no plan row.
 */

import {
  type PlanDecisionQueryable,
  type PlannerDecisionView,
  readPlanDecision,
  readPlanDecisionCategory,
} from "../infra/plan-decision-repository.ts";

export type { PlannerDecisionView };

export function readPlannerDecision(pool: PlanDecisionQueryable, taskId: string): Promise<PlannerDecisionView | null> {
  return readPlanDecision(pool, taskId);
}

/** The task category the planner triaged the task into, or null (Bring a Talent sends it as the task type). */
export function readPlannerCategory(pool: PlanDecisionQueryable, taskId: string) {
  return readPlanDecisionCategory(pool, taskId);
}
