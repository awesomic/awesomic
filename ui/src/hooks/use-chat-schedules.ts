import { useCallback, useEffect, useRef, useState } from "react";
import {
  deleteSchedule,
  listExecutions,
  listSchedules,
  pauseSchedule,
  type RunNowResult,
  resumeSchedule,
  runScheduleNow,
  type Schedule,
  type ScheduleExecution,
} from "../api/scheduled-runs";
import {
  CHAT_EXECUTION_LIMIT,
  mergeChatExecutions,
  NO_CHAT_EXECUTIONS,
  NO_CHAT_SCHEDULES,
  schedulesForChat,
} from "../lib/chat-schedules";

export interface ChatSchedules {
  /** The schedules that run in this chat. Empty until loaded, and for a chat that has none. */
  schedules: Schedule[];
  executions: ScheduleExecution[];
  /** True while the runs of an opened panel are loading. */
  loading: boolean;
  error: string | null;
  /** Reloads the executions; the panel calls it each time it opens. */
  loadExecutions: () => Promise<void>;
  pause: (id: string) => Promise<void>;
  resume: (id: string) => Promise<void>;
  runNow: (id: string) => Promise<RunNowResult>;
  remove: (id: string) => Promise<void>;
}

/**
 * The scheduled runs of one chat, for its menu. The server lists schedules by team or project, not by chat,
 * so the list is fetched once per chat and narrowed here; a chat with no schedule never shows the menu row.
 * The state is local to the chat on purpose: the /scheduled page keeps its own shared store, and two screens
 * writing the same store would overwrite each other's project filter.
 */
export function useChatSchedules(taskId: string | null): ChatSchedules {
  const [schedules, setSchedules] = useState<Schedule[]>(NO_CHAT_SCHEDULES);
  const [executions, setExecutions] = useState<ScheduleExecution[]>(NO_CHAT_EXECUTIONS);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const currentTask = useRef<string | null>(taskId);
  currentTask.current = taskId;
  // Each request takes a ticket and only the newest one may write state, so a slow older answer (an earlier
  // open of the panel, or a chat the person has left) cannot overwrite a newer one.
  const scheduleTicket = useRef(0);
  const executionTicket = useRef(0);

  const refreshSchedules = useCallback(async (): Promise<Schedule[]> => {
    const ticket = ++scheduleTicket.current;
    const { schedules: all } = await listSchedules();
    const own = schedulesForChat(all, currentTask.current);
    if (scheduleTicket.current === ticket) setSchedules(own);
    return own;
  }, []);

  useEffect(() => {
    // A new chat drops everything the previous one still had in flight or on screen.
    scheduleTicket.current++;
    executionTicket.current++;
    setSchedules(NO_CHAT_SCHEDULES);
    setExecutions(NO_CHAT_EXECUTIONS);
    setLoading(false);
    setError(null);
    if (!taskId) return;
    let cancelled = false;
    // A failed first request leaves the panel's empty state, but only while it is still the newest request: the
    // row is open from the first render, so a newer panel load may already have filled the list.
    const request = refreshSchedules();
    const ticket = scheduleTicket.current;
    request.catch(() => {
      if (!cancelled && scheduleTicket.current === ticket) setSchedules(NO_CHAT_SCHEDULES);
    });
    return () => {
      cancelled = true;
    };
  }, [taskId, refreshSchedules]);

  const loadExecutions = useCallback(async () => {
    const ticket = ++executionTicket.current;
    const isLatest = () => executionTicket.current === ticket;
    setLoading(true);
    setError(null);
    try {
      const own = await refreshSchedules();
      let failed = 0;
      const batches = await Promise.all(
        own.map((schedule) =>
          listExecutions(schedule.id, { limit: CHAT_EXECUTION_LIMIT })
            .then((res) => res.executions)
            .catch(() => {
              failed++;
              return NO_CHAT_EXECUTIONS;
            }),
        ),
      );
      if (!isLatest()) return;
      // When every history request failed the runs already on screen stay; otherwise the runs that did load are shown.
      if (own.length === 0 || failed < own.length) setExecutions(mergeChatExecutions(batches));
      if (failed > 0) setError("Some recent runs could not be loaded.");
    } catch (err) {
      if (isLatest()) setError(err instanceof Error ? err.message : "Failed to load scheduled runs");
    } finally {
      if (isLatest()) setLoading(false);
    }
  }, [refreshSchedules]);

  const act = useCallback(
    async <T>(action: () => Promise<T>): Promise<T> => {
      const result = await action();
      await loadExecutions();
      return result;
    },
    [loadExecutions],
  );

  return {
    schedules,
    executions,
    loading,
    error,
    loadExecutions,
    pause: useCallback((id) => act(() => pauseSchedule(id)).then(() => undefined), [act]),
    resume: useCallback((id) => act(() => resumeSchedule(id)).then(() => undefined), [act]),
    runNow: useCallback((id) => act(() => runScheduleNow(id)), [act]),
    remove: useCallback((id) => act(() => deleteSchedule(id)).then(() => undefined), [act]),
  };
}
