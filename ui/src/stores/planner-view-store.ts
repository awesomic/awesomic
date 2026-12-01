import { create } from "zustand";

/**
 * What the planning step shows on a task (#4710) that the server's plan does
 * not say: the person pressed "Skip questions" (the brief shows, built from the
 * request as written), or "Adjust answers" (the question card reopens over a
 * Ready brief). Shared by the thread and the composer slot, kept per task so
 * another task never inherits it, and never stored: a reload starts from the plan.
 */
export interface PlannerViewState {
  skippedTaskId: string | null;
  adjustingTaskId: string | null;
  skip: (taskId: string) => void;
  unskip: () => void;
  startAdjusting: (taskId: string) => void;
  stopAdjusting: () => void;
}

export const usePlannerViewStore = create<PlannerViewState>((set) => ({
  skippedTaskId: null,
  adjustingTaskId: null,
  skip: (taskId) => set({ skippedTaskId: taskId, adjustingTaskId: null }),
  unskip: () => set({ skippedTaskId: null }),
  startAdjusting: (taskId) => set({ adjustingTaskId: taskId, skippedTaskId: null }),
  stopAdjusting: () => set({ adjustingTaskId: null }),
}));
