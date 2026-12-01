import { useEffect, useRef } from "react";
import * as tasksApi from "@/api/tasks";
import { serverTaskToTask } from "@/lib/server-task-to-task";
import { claimTaskFetchSequence, type Task, useTaskStore } from "@/stores/task-store";

/**
 * Rows the desktop shell asks for per poll.
 *
 * The route answers `GET /tasks` ordered by `last_activity_at DESC`, so any chat
 * that received something since the previous poll is in the first page by
 * construction. A chat cannot be active and still be ranked below the cutoff.
 * This is why a short page does not mean a missed notification, and it is why
 * the value matches `RECENTS_PAGE_SIZE` — both are "a screenful", never "the
 * cache".
 */
export const DESKTOP_TASK_ACTIVITY_POLL_PAGE_SIZE = 24;

/** Cadence while the window is in front of the user. */
export const DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS = 15_000;

/**
 * Cadence while the window is hidden or minimized.
 *
 * Not zero: a minimized desktop window is exactly the one whose background
 * activity still owes the user a native notification. It is four times slower
 * because nobody is watching it, and because a minimized window is also the one
 * that cannot pick up a new web bundle until it is brought forward.
 */
export const DESKTOP_TASK_ACTIVITY_HIDDEN_POLL_INTERVAL_MS = 60_000;

/** How long to wait before the next poll, given what the user is doing. */
export function desktopTaskPollIntervalMs(visibility: DocumentVisibilityState): number {
  return visibility === "visible"
    ? DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS
    : DESKTOP_TASK_ACTIVITY_HIDDEN_POLL_INTERVAL_MS;
}

/**
 * Whether a tick must do nothing.
 *
 * Skipping beats queueing. Under load the endpoint is slow, and a queue would
 * turn one slow poll into a backlog of overlapping polls — the exact shape of
 * problem this poll exists to stop. The next tick tries again regardless.
 */
export function shouldSkipDesktopTaskPoll(inFlight: boolean): boolean {
  return inFlight;
}

type NewestTaskPageListener = (tasks: Task[]) => void;

const newestPageListeners = new Set<NewestTaskPageListener>();

/**
 * Hands every page this poll lands to `listener` until the returned function
 * is called.
 *
 * Recents reads its live order from here in the desktop app instead of
 * polling the same first page a second time: one request per tick, whoever is
 * looking at it.
 */
export function subscribeDesktopTaskActivityPage(listener: NewestTaskPageListener): () => void {
  newestPageListeners.add(listener);
  return () => {
    newestPageListeners.delete(listener);
  };
}

/**
 * Keeps the desktop task cache fresh without walking it.
 *
 * The shell used to run the full authoritative walk — up to
 * two 200-row cursor pages — every 15
 * seconds, forever, including in windows the user had minimized. Each page is
 * a decorated query that costs production roughly a second of Postgres CPU, so
 * a handful of long-lived desktop windows were enough to saturate the
 * connection pool on their own.
 *
 * This polls one small page instead and merges it through the store. The
 * authoritative walk still runs once on mount, so the cache is seeded exactly
 * as before; this only maintains it afterwards.
 */
export function useDesktopTaskActivityPoll(active = true): void {
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let inFlight = false;

    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const scheduleNext = (delayMs: number) => {
      clearTimer();
      if (disposed) return;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        void tick();
      }, delayMs);
    };

    const tick = async () => {
      if (disposed) return;
      // Arm the next tick BEFORE any request goes out. The cadence is a property
      // of the clock, not of any one request, so tying it to request lifetime
      // lets one slow response push every later tick out by however long it took.
      scheduleNext(desktopTaskPollIntervalMs(document.visibilityState));
      if (shouldSkipDesktopTaskPoll(inFlight)) return;
      inFlight = true;
      const creatorFilter = useTaskStore.getState().creatorFilter;
      // Claimed before the request leaves, so an archive that started while the
      // page was in flight still outranks this response.
      const fetchedAtSequence = claimTaskFetchSequence();
      try {
        const page = await tasksApi.fetchTaskPage({
          limit: DESKTOP_TASK_ACTIVITY_POLL_PAGE_SIZE,
          ...(creatorFilter ? { creator: creatorFilter } : {}),
        });
        if (!disposed && useTaskStore.getState().creatorFilter === creatorFilter) {
          // `nextCursor` is deliberately ignored: following it is what made this
          // poll expensive, and nothing here needs the rest of the list.
          const tasks = page.tasks.map(serverTaskToTask);
          useTaskStore.getState().ingestTaskPage(tasks, fetchedAtSequence);
          // Listeners are promised the whole team's newest page; an author-narrowed
          // page would read to them as every other author's chats being gone.
          if (!creatorFilter) for (const listener of newestPageListeners) listener(tasks);
        }
      } catch {
        // A background freshness poll must not surface to the user. The store
        // keeps the last good list and the next tick retries.
      } finally {
        inFlight = false;
      }
    };

    const onVisibilityChange = () => {
      // Returning to a minimized window should not wait out the rest of a
      // hidden-cadence wait; the user is looking at the answer.
      if (document.visibilityState !== "visible") return;
      if (inFlight) return;
      clearTimer();
      void tick();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    scheduleNext(desktopTaskPollIntervalMs(document.visibilityState));

    return () => {
      disposed = true;
      clearTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [active]);
}
