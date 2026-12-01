// Not in the open-source edition. Private source: same path.
//
// Hiring talent with a 48h trial is not in this edition: the Brief Planner offers only the types the
// client can order, and nothing is held for a purchase.

import type { TalentTaskType, TalentTaskTypes } from "../../../api/talent-task-types";

export type PlannerSendNext = "trial" | "plan" | null;

export type PlannerTrialOffer = undefined;

export function plannerCatalog(types: TalentTaskTypes | undefined): readonly TalentTaskType[] | null {
  if (!types) return null;
  return types.canSubmit ? types.taskTypes : [];
}

// biome-ignore lint/suspicious/noExplicitAny: hidden type; this edition never returns one (editions rule 3).
export type PlannerPurchaseAction = any;

export function plannerStartsOnHold(_types: TalentTaskTypes | undefined): boolean {
  return false;
}

export function usePlannerTrialOffer(_needed: boolean): PlannerTrialOffer {
  return undefined;
}

export function plannerPurchaseHint(_trial: PlannerTrialOffer, _type: TalentTaskType): string | null {
  return null;
}

export function plannerPurchaseAction(
  _trial: PlannerTrialOffer,
  _type: TalentTaskType,
  _canBuy: boolean,
  _startsOnHold: boolean,
): PlannerPurchaseAction | null {
  return null;
}

export function plannerSendDestination(
  _next: PlannerSendNext,
  _input: { taskId: string; type: TalentTaskType | null; trial: PlannerTrialOffer },
): string | null {
  return null;
}
