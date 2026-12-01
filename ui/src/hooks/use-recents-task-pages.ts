import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import * as tasksApi from "@/api/tasks";
import { subscribeDesktopTaskActivityPage } from "@/hooks/use-desktop-task-activity-poll";
import { shouldRefreshDesktopTaskActivity } from "@/lib/desktop-native-notifications";
import { isDesktopApp } from "@/lib/desktop-shell";
import { mergeIdKeyedPages } from "@/lib/merge-id-keyed-pages";
import { rowsBeyondTaskPage, taskActivityMs } from "@/lib/merge-task-list";
import { READ_RECEIPT_POLL_INTERVAL_MS } from "@/lib/read-receipt-timing";
import { serverTaskToTask } from "@/lib/server-task-to-task";
import { registerAuthenticatedStateReset } from "@/stores/authenticated-state-registry";
import { claimTaskFetchSequence, mostRecentTasksForCache, type Task, useTaskStore } from "@/stores/task-store";

/**
 * Rows per network page.
 *
 * Wire-visible: it becomes `?limit=` on `GET /tasks`, whose own default is 200.
 * Recents asks for far less on purpose — it renders roughly this many rows above
 * the fold, and the whole point is that the first screen must not wait for a
 * page sized for the sidebar's needs. Pages after the first are fetched only as
 * the user scrolls, so a short history costs exactly one request.
 */
export const RECENTS_PAGE_SIZE = 24;

/** Enough warm rows to fill the first screen without out-scrolling the seed. */
const WARM_START_LIMIT = RECENTS_PAGE_SIZE;

/**
 * How many lists (author + search) keep their scrolled-in pages for the visit
 * back. Each entry holds row references the task store already owns, so the
 * bound is about not keeping a forgotten teammate's history alive, not bytes.
 */
const MAX_REMEMBERED_LISTS = 8;

/** Triggers closer together than this share one live refresh (tab return fires `focus` and `visibilitychange`). */
const MIN_REFRESH_GAP_MS = 5_000;

export interface RecentsTaskPages {
  /** Page-local rows in server order: newest activity first. */
  pageTasks: Task[];
  /** First page of the current query is still in flight and nothing is shown yet. */
  loading: boolean;
  /** A further page is in flight; the rows already on screen stay put. */
  loadingMore: boolean;
  error: string | null;
  /** The server offered another page. */
  hasMore: boolean;
  loadMore: () => void;
  retry: () => void;
}

/**
 * Recents' own cursor-paginated read of the chat list.
 *
 * Recents used to render the shared task store, which walks every cursor page
 * before it commits, so opening the page waited on the user's entire history.
 * Here the first page paints on its own, and later pages arrive as the user
 * scrolls.
 *
 * Two things keep that from turning into a second, divergent source of truth:
 *
 * - Every page that lands is also ingested into the global store. That store is
 *   where `updateTask`, `beginTaskRename` and `endTaskRemoval` look a row up,
 *   and each of them silently no-ops on an id it cannot find — so a row known
 *   only to this hook would be un-renameable, un-archivable and frozen against
 *   its own live SSE updates.
 * - The first render is seeded from the persisted store cache, so the instant
 *   warm list Recents has always painted on boot survives.
 * - Coming back from a chat restores every page scrolled in earlier, with its
 *   cursor, and refreshes only the newest page. Otherwise each return dropped
 *   back to one page and walked the older ones again before scroll restoration
 *   could reach the chat the user had opened. Every list the page commits —
 *   a scrolled-in page, a live refresh — is what the next visit starts from.
 *
 * - While the page is visible its newest page is re-read every
 *   `READ_RECEIPT_POLL_INTERVAL_MS` and on return to the tab, so a chat with
 *   new activity rises to the top without leaving the page. The desktop app
 *   already polls that page for the whole shell; there Recents takes the
 *   shell poll's pages instead of sending its own. A hidden browser tab sends
 *   nothing.
 *
 * `creatorId` narrows the list to one author on the server. Filtering pages on
 * the client instead meant a member of a busy team could page through hundreds
 * of teammates' chats before reaching one of their own, staring at an empty
 * "no matches so far" screen the whole time.
 *
 * `search` narrows it the same way, by title or message text. Messages never
 * reach the client, so the match can only be made on the server. A search list
 * never takes the desktop shell's team page: that page is not filtered by the
 * search, so it re-reads its own newest page on the browser interval instead.
 */
export function useRecentsTaskPages(creatorId: string | null = null, search = ""): RecentsTaskPages {
  const ingestTaskPage = useTaskStore((s) => s.ingestTaskPage);
  const listKey = recentsListKey(creatorId, search);
  const [initial] = useState(() => startingList(creatorId, search));
  const [pageTasks, setPageTasks] = useState<Task[]>(initial.tasks);
  // A warm list is already on screen, so the first fetch is a revalidation, not
  // a blank wait: flashing a skeleton over it would undo the instant paint.
  const [loading, setLoading] = useState(() => initial.tasks.length === 0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(initial.nextCursor !== null);
  const [listedKey, setListedKey] = useState(listKey);
  const nextCursorRef = useRef<string | null>(initial.nextCursor);
  // The rows the next page or refresh merges into. Kept beside the state so the
  // merge and the remembered copy are computed once, from the same value.
  const listRef = useRef<Task[]>(initial.tasks);
  // The list on screen came back from an earlier visit, so the first page
  // refreshes its head instead of replacing the older pages under it.
  const rememberedRef = useRef(initial.remembered);
  const hasVisibleRowsRef = useRef(initial.tasks.length > 0);
  const generationRef = useRef(0);
  const inFlightRef = useRef(false);
  const refreshInFlightRef = useRef(false);
  const lastRefreshAtRef = useRef(0);
  const firstPageLandedRef = useRef(false);
  const lastModeRef = useRef<"replace" | "append">("replace");

  // The previous query's request is retired as the new filter commits, before
  // paint. The fetch effect's cleanup runs later, after paint, so a response
  // landing in between would otherwise still own the list and paint the old
  // query's rows. A commit-time effect, not a render-time write: a render
  // React discards must not retire the request of the filter still on screen.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new `listKey` is the trigger; the body never reads it.
  useLayoutEffect(() => {
    return () => {
      generationRef.current += 1;
      inFlightRef.current = false;
    };
  }, [listKey]);

  // A new author or search is a new list. Swap during render rather than in the
  // fetch effect, so the previous query's rows never paint under the new one.
  if (listedKey !== listKey) {
    const start = startingList(creatorId, search);
    setListedKey(listKey);
    setPageTasks(start.tasks);
    setLoading(start.tasks.length === 0);
    setLoadingMore(false);
    setError(null);
    setHasMore(start.nextCursor !== null);
  }

  useLayoutEffect(() => {
    listRef.current = pageTasks;
  }, [pageTasks]);

  /**
   * Put a list on screen and remember it for the visit back. Warm rows from
   * the cache are never remembered: they carry no cursor, so a visit starting
   * from them could not scroll on. A list is remembered once a server page
   * landed under it, or when it came back from memory with its cursor.
   */
  const commitList = useCallback(
    (next: Task[], nextCursor: string | null, epoch: number) => {
      listRef.current = next;
      hasVisibleRowsRef.current = next.length > 0;
      nextCursorRef.current = nextCursor;
      if (firstPageLandedRef.current || rememberedRef.current) rememberList(listKey, next, nextCursor, epoch);
      setHasMore(nextCursor !== null);
      setPageTasks(next);
    },
    [listKey],
  );

  const fetchPage = useCallback(
    async (mode: "replace" | "append") => {
      if (inFlightRef.current) return;
      const cursor = mode === "append" ? nextCursorRef.current : null;
      if (mode === "append" && cursor === null) return;
      const generation = generationRef.current;
      // Claimed before the request leaves, so an archive started while it is in
      // flight outranks this response.
      const fetchedAtSequence = claimTaskFetchSequence();
      const epoch = rememberedListsEpoch;
      inFlightRef.current = true;
      lastModeRef.current = mode;
      setError(null);
      if (mode === "append") setLoadingMore(true);
      else setLoading(!hasVisibleRowsRef.current);
      try {
        const page = await tasksApi.fetchTaskPage({
          limit: RECENTS_PAGE_SIZE,
          ...(creatorId ? { creator: creatorId } : {}),
          ...(search ? { search } : {}),
          ...(cursor ? { cursor } : {}),
        });
        // A response from a query the user has already left owns nothing here,
        // and must not advance the cursor the live query is walking.
        if (generation !== generationRef.current) return;
        // Refuse a cursor that would loop before anything is committed.
        if (cursor !== null && page.nextCursor === cursor) {
          throw new Error("Task list pagination cursor did not advance");
        }
        const tasks = page.tasks.map(serverTaskToTask);
        // Before render, not after: the store is what makes rename, archive and
        // live status work for these rows.
        ingestTaskPage(tasks, fetchedAtSequence);
        let next: Task[] | null = null;
        let nextCursor = page.nextCursor;
        if (mode === "replace" && rememberedRef.current && joinsRememberedList(listRef.current, tasks)) {
          // Everything active since the last visit is inside this page, so it
          // goes on top of the remembered pages, and the remembered cursor
          // still continues after the remembered tail.
          const authority = page.nextCursor === null ? "whole-list" : "newest-page";
          next = mergeNewestPage(listRef.current, tasks, authority);
          nextCursor = authority === "whole-list" ? null : nextCursorRef.current;
        }
        if (mode === "replace") {
          firstPageLandedRef.current = true;
          rememberedRef.current = false;
        }
        next ??= mergeIdKeyedPages(listRef.current, tasks, mode);
        commitList(next, nextCursor, epoch);
      } catch (err) {
        if (generation !== generationRef.current) return;
        // Keep the rows already on screen: a failed page loses a screenful of
        // history, not the list the user is reading.
        setError(err instanceof Error ? err.message : "Failed to fetch chats");
      } finally {
        inFlightRef.current = false;
        if (generation === generationRef.current) {
          if (mode === "append") setLoadingMore(false);
          else setLoading(false);
        }
      }
    },
    [creatorId, search, ingestTaskPage, commitList],
  );

  useEffect(() => {
    // The same start the render painted: nothing writes a remembered list
    // between that render and this commit.
    const start = startingList(creatorId, search);
    nextCursorRef.current = start.nextCursor;
    rememberedRef.current = start.remembered;
    hasVisibleRowsRef.current = start.tasks.length > 0;
    firstPageLandedRef.current = false;
    lastRefreshAtRef.current = 0;
    void fetchPage("replace");
    return () => {
      // Retire this query so a response in flight cannot settle after unmount.
      generationRef.current += 1;
      inFlightRef.current = false;
    };
  }, [creatorId, search, fetchPage]);

  const applyNewestPage = useCallback(
    (head: Task[], authority: NewestPageAuthority, epoch: number) => {
      if (head.length === 0 && authority !== "whole-list") return;
      // A whole list has nothing beyond it any more, so there is nothing to scroll to.
      const nextCursor = authority === "whole-list" ? null : nextCursorRef.current;
      commitList(mergeNewestPage(listRef.current, head, authority), nextCursor, epoch);
    },
    [commitList],
  );

  // Separate from `fetchPage`: a refresh never shows a spinner, and must not
  // make a scroll's `loadMore` bounce off its in-flight guard.
  const refreshNewestPage = useCallback(async () => {
    // A first page or an older page in flight answers for itself.
    if (inFlightRef.current || refreshInFlightRef.current) return;
    // A tab return fires both `focus` and `visibilitychange`, and the interval
    // may tick right after: one read answers all of them.
    if (Date.now() - lastRefreshAtRef.current < MIN_REFRESH_GAP_MS) return;
    // Until a first page has landed there is no list to refresh: retry that
    // page instead, so its error clears and scrolling works again.
    if (!firstPageLandedRef.current) {
      void fetchPage("replace");
      return;
    }
    lastRefreshAtRef.current = Date.now();
    const generation = generationRef.current;
    const fetchedAtSequence = claimTaskFetchSequence();
    const epoch = rememberedListsEpoch;
    refreshInFlightRef.current = true;
    try {
      const page = await tasksApi.fetchTaskPage({
        limit: RECENTS_PAGE_SIZE,
        ...(creatorId ? { creator: creatorId } : {}),
        ...(search ? { search } : {}),
      });
      if (generation !== generationRef.current) return;
      const tasks = page.tasks.map(serverTaskToTask);
      ingestTaskPage(tasks, fetchedAtSequence);
      applyNewestPage(tasks, page.nextCursor === null ? "whole-list" : "newest-page", epoch);
    } catch {
      // A background refresh never surfaces: the list on screen stays, and the
      // next tick tries again.
    } finally {
      refreshInFlightRef.current = false;
    }
  }, [applyNewestPage, creatorId, search, fetchPage, ingestTaskPage]);

  useEffect(() => {
    const generation = generationRef.current;
    // A sign-out retires what this mount may remember, even while it stays up.
    const epoch = rememberedListsEpoch;
    // The shell's team page is not filtered by the search, so a search list
    // re-reads its own newest page below, as a browser tab does.
    if (!search && shouldRefreshDesktopTaskActivity(isDesktopApp())) {
      // The desktop shell already polls the team's newest page; Recents reads
      // that instead of sending a second request. Every chat in the team list
      // that moved since the last tick is on that page.
      return subscribeDesktopTaskActivityPage((tasks) => {
        if (generation !== generationRef.current) return;
        if (creatorId === null) {
          applyNewestPage(tasks, "newest-page", epoch);
          return;
        }
        // An author list can reach further than the team page (an admin's
        // teammate filter spans teams), so the page may move rows, never drop them.
        applyNewestPage(
          tasks.filter((task) => task.createdBy === creatorId),
          "subset",
          epoch,
        );
      });
    }
    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") void refreshNewestPage();
    };
    const timer = window.setInterval(refreshIfVisible, READ_RECEIPT_POLL_INTERVAL_MS);
    document.addEventListener("visibilitychange", refreshIfVisible);
    window.addEventListener("focus", refreshIfVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshIfVisible);
      window.removeEventListener("focus", refreshIfVisible);
    };
  }, [applyNewestPage, creatorId, search, refreshNewestPage]);

  const loadMore = useCallback(() => {
    void fetchPage("append");
  }, [fetchPage]);

  const retry = useCallback(() => {
    void fetchPage(lastModeRef.current);
  }, [fetchPage]);

  return { pageTasks, loading, loadingMore, error, hasMore, loadMore, retry };
}

/**
 * What a fresh newest page can say about the rows already loaded.
 *
 * - `whole-list`: the server's answer had no next cursor, so it is the list.
 * - `newest-page`: the server's first page for exactly this list.
 * - `subset`: this list's rows taken from a wider read (the desktop shell's
 *   team page). It can move rows, but its silence about a row proves nothing:
 *   an admin's author list reaches teams the team page does not cover.
 */
export type NewestPageAuthority = "whole-list" | "newest-page" | "subset";

/**
 * Put a fresh newest page on top of the pages already loaded.
 *
 * The server orders by newest activity, so a newest page is authoritative down
 * to its oldest row: a loaded row it skipped that is at least as new is gone
 * (archived, moved away), and a strictly older one still belongs below it. The
 * rest of what the user scrolled in stays, in order, and the cursor that
 * continues after it stays valid.
 */
export function mergeNewestPage(
  existing: readonly Task[],
  head: readonly Task[],
  authority: NewestPageAuthority,
): Task[] {
  if (authority === "whole-list") return [...head];
  if (head.length === 0) return [...existing];
  if (authority === "newest-page") return [...head, ...rowsBeyondTaskPage(existing, head)];
  // A subset only adds and moves rows. A row older than everything loaded would
  // land above rows a later page has yet to deliver, so it waits for that page.
  const oldestLoaded = existing.length > 0 ? Math.min(...existing.map(taskActivityMs)) : Number.NEGATIVE_INFINITY;
  const byId = new Map(existing.map((task) => [task.id, task]));
  for (const task of head) {
    if (byId.has(task.id) || taskActivityMs(task) >= oldestLoaded) byId.set(task.id, task);
  }
  // Stable, so rows with equal activity keep their loaded order.
  return [...byId.values()].sort((a, b) => taskActivityMs(b) - taskActivityMs(a));
}

function recentsListKey(creatorId: string | null, search: string): string {
  return JSON.stringify([creatorId, search]);
}

interface RememberedList {
  tasks: Task[];
  nextCursor: string | null;
}

/** Scrolled-in pages per list (author + search), in least-recently-written order. */
const rememberedLists = new Map<string, RememberedList>();
/** Bumped when the signed-in account changes, so a page still in flight cannot refill the cleared lists. */
let rememberedListsEpoch = 0;

registerAuthenticatedStateReset("recents-remembered-lists", () => {
  rememberedLists.clear();
  rememberedListsEpoch += 1;
});

// A chat archived or deleted anywhere — sidebar, chat page, a deleted project —
// leaves the remembered pages once the removal commits, not when it starts, so
// an undone archive keeps its place. Store membership cannot tell this story:
// the store keeps only its newest pages, so an older remembered chat is
// legitimately absent from it.
useTaskStore.subscribe((state, previous) => {
  if (rememberedLists.size === 0) return;
  if (
    state.taskListMutations === previous.taskListMutations &&
    state.removalStartedAfterFetch === previous.removalStartedAfterFetch &&
    state.pendingRemovalIds === previous.pendingRemovalIds
  ) {
    return;
  }
  for (const [key, list] of rememberedLists) {
    const tasks = withoutRemovedChats(list.tasks, state);
    if (tasks.length !== list.tasks.length) rememberedLists.set(key, { ...list, tasks });
  }
});

/**
 * Drops chats whose removal committed. The delete mutation says so until the
 * store's next walk acknowledges it; the removal marker outlives that for the
 * rest of the session, which is what keeps a row the page still holds from
 * being remembered again after the acknowledgement.
 */
function withoutRemovedChats(tasks: Task[], state: ReturnType<typeof useTaskStore.getState>): Task[] {
  return tasks.filter((task) => {
    const mutation = state.taskListMutations[task.id];
    if (mutation?.kind === "delete" && mutation.phase === "committed") return false;
    return state.removalStartedAfterFetch[task.id] === undefined || state.pendingRemovalIds[task.id] === true;
  });
}

function rememberList(listKey: string, tasks: Task[], nextCursor: string | null, epoch: number) {
  if (epoch !== rememberedListsEpoch) return;
  rememberedLists.delete(listKey);
  rememberedLists.set(listKey, { tasks: withoutRemovedChats(tasks, useTaskStore.getState()), nextCursor });
  if (rememberedLists.size > MAX_REMEMBERED_LISTS) {
    const oldest = rememberedLists.keys().next().value;
    if (oldest !== undefined) rememberedLists.delete(oldest);
  }
}

/**
 * The list to paint before the network answers: the pages remembered from an
 * earlier visit when there are any, otherwise the store's warm rows.
 */
function startingList(
  creatorId: string | null,
  search: string,
): { tasks: Task[]; nextCursor: string | null; remembered: boolean } {
  const remembered = rememberedLists.get(recentsListKey(creatorId, search));
  if (remembered && remembered.tasks.length > 0) {
    return { tasks: remembered.tasks, nextCursor: remembered.nextCursor, remembered: true };
  }
  return { tasks: warmStartRows(creatorId, search), nextCursor: null, remembered: false };
}

/**
 * Whether a fresh first page joins up with the remembered pages.
 *
 * It does when the page still holds a remembered row with the same activity
 * time. Anything active since the visit sorts above that untouched row, so it
 * is all inside the fresh page and none of it can be stranded between the head
 * and the remembered cursor. Without such a row more than a page of chats
 * moved, and only a plain replace is honest.
 */
function joinsRememberedList(remembered: readonly Task[], head: readonly Task[]): boolean {
  const rememberedById = new Map(remembered.map((task) => [task.id, task]));
  return head.some((task) => {
    const before = rememberedById.get(task.id);
    return before !== undefined && taskActivityMs(before) === taskActivityMs(task);
  });
}

/**
 * The warm rows to paint before the network answers.
 *
 * The store rehydrates its persisted cache synchronously at boot, so this is
 * populated on a return visit and empty on a cold one. A search has none: the
 * cache cannot tell which chats match by message text.
 */
function warmStartRows(creatorId: string | null, search: string): Task[] {
  if (search) return [];
  const cached = useTaskStore.getState().tasks;
  return mostRecentTasksForCache(
    creatorId ? cached.filter((task) => task.createdBy === creatorId) : cached,
    WARM_START_LIMIT,
  );
}
