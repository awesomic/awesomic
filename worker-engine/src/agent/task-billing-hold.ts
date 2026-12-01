// Not in the open-source edition. Private source: same path.
// No billing hold in this edition: a send the account can run is never parked, so no task is held,
// none is ever "first turn" for a hold, and Start task always answers "not held".
import { ConflictError } from "@/shared/index.ts";

/** The `tasks.hold_reason` value migration 366 allows; this edition never writes it. */
export const TASK_HOLD_REASON_BILLING = "billing";
export const TASK_HOLD_REASONS = [TASK_HOLD_REASON_BILLING] as const;
export type TaskHoldReason = string;

export const BILLING_HOLD_CONFLICT_MESSAGE = "This task is on hold.";
export const TASK_NOT_HELD_MESSAGE = "This task isn't on hold.";

export class TaskBillingHoldError extends ConflictError {
  constructor() {
    super(BILLING_HOLD_CONFLICT_MESSAGE);
    this.name = "TaskBillingHoldError";
  }
}

export class TaskNotHeldError extends ConflictError {
  constructor() {
    super(TASK_NOT_HELD_MESSAGE);
    this.name = "TaskNotHeldError";
  }
}

export function billingHoldConflict(): TaskBillingHoldError {
  return new TaskBillingHoldError();
}

/** Core refuses a turn on a client-held Talent task with this. This edition has no Talent tasks, so it never fires. */
export const TALENT_TASK_ON_HOLD_MESSAGE = "This task is on hold. Resume it to keep working on the brief.";

export function talentTaskOnHoldConflict(): ConflictError {
  return new ConflictError(TALENT_TASK_ON_HOLD_MESSAGE);
}

// The first-turn read is core (the brief planner and session claims use it).
export { isTaskFirstTurn, TASK_FIRST_TURN_SQL } from "./task-first-turn.ts";

/** Never held, so nothing is released. */
export async function releaseTaskBillingHold(
  _db: unknown,
  _taskId: string,
  _input: { status: string; heldLongerThan?: string },
): Promise<boolean> {
  return false;
}

export async function holdTaskForBilling(_pool: unknown, _taskId: string): Promise<{ outcome: "started" }> {
  return { outcome: "started" };
}

export async function undoTaskBillingHold(_queryable: unknown, _taskId: string, _priorStatus: string): Promise<void> {}

export async function readTaskHoldReason(_queryable: unknown, _taskId: string): Promise<TaskHoldReason | null> {
  return null;
}
