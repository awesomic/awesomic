import { create } from "zustand";
import { ApiError } from "../api/client";
import * as tasksApi from "../api/tasks";
import { isUuid } from "../lib/uuid";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

type TabTaskProjectsState = {
  projects: Readonly<Record<string, string | null>>;
  failed: readonly string[];
  resolve: (taskIds: readonly string[]) => void;
  retryFailed: () => void;
  reset: () => void;
};

const pending = new Set<string>();
let generation = 0;

export const useTabTaskProjects = create<TabTaskProjectsState>()((set, get) => ({
  projects: {},
  failed: [],
  resolve: (taskIds) => {
    const known = get().projects;
    const asked = generation;
    for (const taskId of taskIds) {
      if (taskId in known || pending.has(taskId)) continue;
      if (!isUuid(taskId)) {
        set((state) => ({ projects: { ...state.projects, [taskId]: null } }));
        continue;
      }
      pending.add(taskId);
      void tasksApi
        .fetchTaskDetail(taskId)
        .then(
          (detail) => detail.projectId ?? null,
          (error: unknown) => (error instanceof ApiError && error.status === 404 ? null : undefined),
        )
        .then((projectId) => {
          pending.delete(taskId);
          if (asked !== generation) return;
          set((state) => {
            const failed = state.failed.filter((id) => id !== taskId);
            if (projectId === undefined) return { failed: [...failed, taskId] };
            return { failed, projects: { ...state.projects, [taskId]: projectId } };
          });
        });
    }
  },
  retryFailed: () => {
    const { failed, resolve } = get();
    if (failed.length > 0) resolve(failed);
  },
  reset: () => {
    generation += 1;
    pending.clear();
    set({ projects: {}, failed: [] });
  },
}));

registerAuthenticatedStateReset("tab-task-projects", () => useTabTaskProjects.getState().reset());
