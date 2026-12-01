// Not in the open-source edition. Private source: same path.
// No billing hold in this edition: a My tasks card is never held, so it shows no badge and no Start task.
import type {
  TaskBillingHoldAction,
  TaskBillingHoldBanner,
  TaskBillingHoldState,
} from "@/lib/billing/task-billing-hold";

export interface HomeTaskHold {
  state: TaskBillingHoldState | null;
  action: TaskBillingHoldAction;
  starting: boolean;
  start: () => Promise<void>;
}

export function useHomeTaskHold(_task: unknown, _onRefresh: unknown): HomeTaskHold {
  return { state: null, action: { kind: "none" }, starting: false, start: async () => {} };
}

export function useHomeTalentHolds(_columns: unknown, _moveOptions: unknown): Record<string, TaskBillingHoldBanner> {
  return {};
}

export function TaskHoldBadge(_props: { state: TaskBillingHoldState | null }): null {
  return null;
}

export function holdBadgeLabel(_state: TaskBillingHoldState | null): string | undefined {
  return undefined;
}

export function HomeTaskHoldAction(_props: {
  task: unknown;
  billingHold: HomeTaskHold | null;
  hold: Pick<HomeTaskHold, "state" | "action"> | null;
}): null {
  return null;
}
