import { create } from "zustand";
import type { PlannerProgress } from "../api/brief-planner";

/**
 * A new task's first planning, while it runs on the New chat page (#4710): the
 * request as typed and what the planner has shown so far (its summarized
 * thinking, then "writing"). Null when no planning is running.
 */
export interface PlannerStartRun {
  prompt: string;
  thinking: string;
  writing: boolean;
}

interface PlannerStartState {
  run: PlannerStartRun | null;
  begin: (prompt: string) => void;
  progress: (event: PlannerProgress) => void;
  end: () => void;
}

export const usePlannerStartStore = create<PlannerStartState>((set) => ({
  run: null,
  begin: (prompt) => set({ run: { prompt, thinking: "", writing: false } }),
  progress: (event) =>
    set((state) =>
      state.run
        ? {
            run:
              event.type === "thinking"
                ? { ...state.run, thinking: state.run.thinking + event.text }
                : { ...state.run, writing: true },
          }
        : state,
    ),
  end: () => set({ run: null }),
}));
