import { create } from "zustand";
// Relative imports for static deps: the `@/` alias flakes under `bun test`
// and can silently drop unrelated specs (AGENTS.md § Conditional gotchas).
import {
  deleteSchedule as apiDeleteSchedule,
  pauseSchedule as apiPauseSchedule,
  resumeSchedule as apiResumeSchedule,
  runScheduleNow as apiRunScheduleNow,
  listExecutions,
  listSchedules,
  type RunNowResult,
  type Schedule,
  type ScheduleExecution,
} from "../api/scheduled-runs";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

// Stable empty references — a fresh `[]` per render would retrigger Zustand
// selectors and loop (AGENTS.md § Conditional gotchas).
const EMPTY_SCHEDULES: Schedule[] = [];
const EMPTY_EXECUTIONS: ScheduleExecution[] = [];

const PER_SCHEDULE_EXECUTION_LIMIT = 10;
const MERGED_EXECUTION_LIMIT = 30;

interface ScheduledRunsState {
  schedules: Schedule[];
  executions: ScheduleExecution[];
  /** Soonest `nextRunAt` (ISO) among active schedules, or null. */
  nextPendingFire: string | null;
  isLoading: boolean;
  error: string | null;
  projectId: string | null;

  fetchForProject: (projectId: string | null) => Promise<void>;
  pause: (id: string) => Promise<void>;
  resume: (id: string) => Promise<void>;
  runNow: (id: string) => Promise<RunNowResult>;
  remove: (id: string) => Promise<void>;
}

function soonestActiveFire(schedules: readonly Schedule[]): string | null {
  let soonest: string | null = null;
  let soonestMs = Number.POSITIVE_INFINITY;
  for (const schedule of schedules) {
    if (schedule.status !== "active" || !schedule.nextRunAt) continue;
    const ms = Date.parse(schedule.nextRunAt);
    if (!Number.isFinite(ms) || ms >= soonestMs) continue;
    soonestMs = ms;
    soonest = schedule.nextRunAt;
  }
  return soonest;
}

function mergeRecentExecutions(batches: readonly ScheduleExecution[][]): ScheduleExecution[] {
  const merged = batches.flat();
  merged.sort((a, b) => Date.parse(b.scheduledFor) - Date.parse(a.scheduledFor));
  return merged.slice(0, MERGED_EXECUTION_LIMIT);
}

export const useScheduledRunsStore = create<ScheduledRunsState>()((set, get) => ({
  schedules: EMPTY_SCHEDULES,
  executions: EMPTY_EXECUTIONS,
  nextPendingFire: null,
  isLoading: false,
  error: null,
  projectId: null,

  fetchForProject: async (projectId: string | null) => {
    set({ isLoading: true, error: null, projectId });
    try {
      // Schedules are team-scoped; projectId is an optional filter. A null
      // project (the bare /scheduled route) lists the whole team's schedules
      // (the path builder omits the filter for a null/undefined project).
      const { schedules } = await listSchedules({ projectId });
      // No team-level executions endpoint exists — merge per-schedule batches
      // client-side. Fine for a dashboard summary (top N rows).
      const batches = await Promise.all(
        schedules.map((schedule) =>
          listExecutions(schedule.id, { limit: PER_SCHEDULE_EXECUTION_LIMIT })
            .then((res) => res.executions)
            .catch(() => EMPTY_EXECUTIONS),
        ),
      );
      set({
        schedules,
        executions: mergeRecentExecutions(batches),
        nextPendingFire: soonestActiveFire(schedules),
        isLoading: false,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to load scheduled runs";
      // Keep the stable EMPTY references on the error path (§4 #4) so selectors
      // don't see a new array identity and loop.
      set({
        error: message,
        isLoading: false,
        schedules: EMPTY_SCHEDULES,
        executions: EMPTY_EXECUTIONS,
        nextPendingFire: null,
      });
    }
  },

  pause: async (id: string) => {
    await apiPauseSchedule(id);
    await refetchActiveProject(get);
  },

  resume: async (id: string) => {
    await apiResumeSchedule(id);
    await refetchActiveProject(get);
  },

  runNow: async (id: string) => {
    const result = await apiRunScheduleNow(id);
    await refetchActiveProject(get);
    return result;
  },

  remove: async (id: string) => {
    await apiDeleteSchedule(id);
    await refetchActiveProject(get);
  },
}));

registerAuthenticatedStateReset("scheduled-runs-store", () => {
  useScheduledRunsStore.setState({
    schedules: EMPTY_SCHEDULES,
    executions: EMPTY_EXECUTIONS,
    nextPendingFire: null,
    isLoading: false,
    error: null,
    projectId: null,
  });
});

async function refetchActiveProject(get: () => ScheduledRunsState): Promise<void> {
  const { projectId, fetchForProject } = get();
  await fetchForProject(projectId);
}
