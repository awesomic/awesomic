/**
 * How far a brief's planning has gone, for the My tasks board (AWE-246).
 *
 * A task waiting on the planner's questions is still a `draft` (a gallery remix is already
 * `completed`), which the board would park On hold (or Done). The board reads this instead: an
 * open plan puts the card in Active with "N of M questions answered". Nothing expires; opening
 * the task resumes the planning.
 *
 * The plan's own status is the build marker: the build moves it to `building`, then `built` with
 * its `build_message_id`, and it never returns to `planning`/`ready`. An open plan has no build.
 */

import { readPlanContext } from "@/agent/brief-planner/remix.ts";
import type { PgPool } from "@/db/pool.ts";
import { readBriefPlansByStatus } from "@/modules/planner/index.ts";
import type { BriefAnswer, BriefPlanStatus, BriefRound } from "@/shared/types/brief-plan.ts";

/** The plan states that still wait on the client. `building` and `built` belong to the build. */
export const OPEN_BRIEF_PLAN_STATUSES = ["planning", "ready"] as const satisfies readonly BriefPlanStatus[];

/** The questions asked so far and how many of them have an answer. */
export interface PlanningProgress {
  answered: number;
  asked: number;
}

/** What an open plan asks of the person: answers (`planning`), or the Build (`ready`). */
export const PLANNING_CARD_STATES = ["waiting", "ready"] as const;
export type PlanningCardState = (typeof PLANNING_CARD_STATES)[number];

/** The card state of each open plan status. Any other status is not open and has none. */
export function planningCardState(planStatus: string): PlanningCardState | null {
  switch (planStatus) {
    case "planning":
      return "waiting";
    case "ready":
      return "ready";
    default:
      return null;
  }
}

/** An open plan as the board needs it: its state, its progress, and whether it plans a gallery remix. */
export interface OpenBriefPlan {
  state: PlanningCardState;
  progress: PlanningProgress;
  remix: boolean;
}

/** Whether a plan's stored `submission_context` carries a remix (`readPlanContext`). */
export function isRemixPlanContext(stored: unknown): boolean {
  const context = typeof stored === "object" && stored !== null && !Array.isArray(stored) ? stored : null;
  return readPlanContext(context as Record<string, unknown> | null).remix !== null;
}

function hasAnswer(answer: BriefAnswer | null | undefined): boolean {
  if (!answer) return false;
  return (answer.optionIds?.length ?? 0) > 0 || (answer.text?.trim().length ?? 0) > 0;
}

/** Every question asked across the rounds, and the ones the client answered. */
export function planningProgress(rounds: BriefRound[]): PlanningProgress {
  let asked = 0;
  let answered = 0;
  for (const round of rounds) {
    for (const question of round.questions) {
      asked += 1;
      if (hasAnswer(round.answers[question.id])) answered += 1;
    }
  }
  return { answered, asked };
}

/**
 * The open plans among these tasks, by task id, in one query over the plan's primary key.
 * A task without a plan, or whose plan is building or built, is absent.
 */
export async function readOpenBriefPlans(pool: PgPool, taskIds: string[]): Promise<Map<string, OpenBriefPlan>> {
  const rows = await readBriefPlansByStatus(pool, taskIds, OPEN_BRIEF_PLAN_STATUSES);
  const plans = new Map<string, OpenBriefPlan>();
  for (const row of rows) {
    const state = planningCardState(row.status);
    if (!state) continue;
    plans.set(row.taskId, {
      state,
      progress: planningProgress(row.rounds),
      remix: isRemixPlanContext(row.submissionContext),
    });
  }
  return plans;
}
