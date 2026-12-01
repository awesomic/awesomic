// Relative imports (AGENTS.md § Conditional gotchas): bun test's `@/*` alias resolution is
// unreliable for anything zustand-store-adjacent.
import { useEffect, useState } from "react";
import { ApiError } from "../api/client";
import type { TaskDetail } from "../api/tasks";
import { fetchTaskDetail } from "../api/tasks";
import { isUuid } from "../lib/uuid";

export interface AgentTaskResolution {
  /** Detail hydrated directly by id when the task is absent from the store. */
  directTaskDetail: TaskDetail | null;
  /**
   * True only after a definitive 404. Deliberately distinct from
   * `directTaskDetail === null`, which is ALSO true while the fetch is in
   * flight and after a transient/network failure. Conflating them would render
   * "not found" for a flaky connection.
   */
  taskConfirmedAbsent: boolean;
  /**
   * True once the lookup has an answer of any kind: in the store, fetched, absent, or a
   * failed fetch. A caller waiting on task metadata stops waiting here instead of forever.
   */
  taskLookupSettled: boolean;
}

/**
 * Resolve a task that is not (yet) in the store by fetching it directly, and
 * classify its absence.
 *
 * Extracted from AgentV2Page so the page does not grow a new state machine:
 * that file is already past the AGENTS.md large-file threshold, where new
 * behavior must arrive through an extraction rather than inline.
 *
 * The 404-vs-transient split is the load-bearing part. A definitive 404 means
 * the task is gone and the caller may render a terminal not-found view; any
 * other failure stays retryable and must not.
 */
export function useAgentTaskResolution(taskId: string, taskInStore: unknown): AgentTaskResolution {
  const [directTaskDetail, setDirectTaskDetail] = useState<TaskDetail | null>(null);
  const [taskConfirmedAbsent, setTaskConfirmedAbsent] = useState(false);
  const [fetchSettled, setFetchSettled] = useState(false);

  useEffect(() => {
    if (taskInStore) {
      setDirectTaskDetail(null);
      setTaskConfirmedAbsent(false);
      setFetchSettled(true);
      return;
    }
    // A malformed id can never resolve: the API answers 400, not 404, and no
    // amount of retrying changes that. Without this the page waits forever on
    // a permanently-invalid request, because every non-404 is treated as
    // transient. Answer locally and skip the pointless round trip.
    if (!isUuid(taskId)) {
      setDirectTaskDetail(null);
      setTaskConfirmedAbsent(true);
      setFetchSettled(true);
      return;
    }
    let cancelled = false;
    setDirectTaskDetail(null);
    setTaskConfirmedAbsent(false);
    setFetchSettled(false);
    void fetchTaskDetail(taskId)
      .then((detail) => {
        if (!cancelled) setDirectTaskDetail(detail);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setDirectTaskDetail(null);
        if (err instanceof ApiError && err.status === 404) {
          setTaskConfirmedAbsent(true);
        } else {
          // Transient/network failure: stays retryable, never renders not-found.
          // eslint-disable-next-line no-console
          console.warn("[useAgentTaskResolution] failed to hydrate direct task detail", err);
        }
      })
      .finally(() => {
        if (!cancelled) setFetchSettled(true);
      });
    return () => {
      cancelled = true;
    };
  }, [taskInStore, taskId]);

  return { directTaskDetail, taskConfirmedAbsent, taskLookupSettled: Boolean(taskInStore) || fetchSettled };
}
