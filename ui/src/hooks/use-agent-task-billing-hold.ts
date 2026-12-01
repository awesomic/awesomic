// Not in the open-source edition. Private source: same path.
// No billing hold in this edition: the Agent page's task is never held.
import { type TaskBillingHold, useTaskBillingHold } from "@/hooks/use-task-billing-hold";

export function useAgentTaskBillingHold(_task: unknown, _directTaskDetail: unknown): TaskBillingHold {
  return useTaskBillingHold(null, { onStarted: () => {}, onChanged: () => {} });
}

export type AgentTaskBillingHold = TaskBillingHold;
