// Not in the open-source edition. Private source: same path.
// No billing hold in this edition: a task is never held, so there is no banner and nothing to start.
import type { TaskBillingHoldBanner } from "@/lib/billing/task-billing-hold";

export interface TaskBillingHold {
  held: boolean;
  banner: TaskBillingHoldBanner | null;
  starting: boolean;
  start: () => Promise<void>;
}

const NOT_HELD: TaskBillingHold = { held: false, banner: null, starting: false, start: async () => {} };

export function useTaskBillingHold(
  _task: unknown,
  _handlers: { onStarted: () => void; onChanged: () => void },
): TaskBillingHold {
  return NOT_HELD;
}
