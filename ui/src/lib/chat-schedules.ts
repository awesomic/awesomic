import type { Schedule, ScheduleExecution } from "../api/scheduled-runs";

// Stable empty references: a fresh `[]` per render would retrigger Zustand selectors and effects.
export const NO_CHAT_SCHEDULES: Schedule[] = [];
export const NO_CHAT_EXECUTIONS: ScheduleExecution[] = [];

/** How many of the newest runs the chat's Scheduled panel lists, and how many each schedule is asked for. */
export const CHAT_EXECUTION_LIMIT = 8;

/**
 * The schedules that run in one chat. A schedule is tied to a chat by `taskId`, which the first run fills in,
 * so a schedule that has not fired yet belongs to no chat. An archived schedule is gone from the person's view.
 */
export function schedulesForChat(schedules: readonly Schedule[], taskId: string | null): Schedule[] {
  if (!taskId) return NO_CHAT_SCHEDULES;
  const own = schedules.filter((schedule) => schedule.taskId === taskId && schedule.status !== "archived");
  return own.length > 0 ? own : NO_CHAT_SCHEDULES;
}

/** The newest runs across a chat's schedules, newest first. */
export function mergeChatExecutions(batches: readonly (readonly ScheduleExecution[])[]): ScheduleExecution[] {
  const merged = batches.flat();
  if (merged.length === 0) return NO_CHAT_EXECUTIONS;
  return merged.sort((a, b) => Date.parse(b.scheduledFor) - Date.parse(a.scheduledFor)).slice(0, CHAT_EXECUTION_LIMIT);
}
