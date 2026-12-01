import { useCallback, useEffect, useRef, useState } from "react";
import * as tasksApi from "@/api/tasks";
import { serverTaskToTask } from "@/lib/server-task-to-task";
import { useInboxReadStore } from "@/stores/inbox-read-store";
import { claimTaskFetchSequence, type Task, useTaskStore } from "@/stores/task-store";

/** How many chats the launcher shows first, and how many each "View more" adds. */
export const RECENT_PAGE_SIZE = 5;
/** Rows per server read: enough to serve several "View more" clicks from one request. */
const SERVER_PAGE_SIZE = 20;

/**
 * The user's own chats as the server listed them, newest first, with the cursor to the
 * older ones (null: the history ended). Only pages the walk read are in it, so it is a
 * gap-free run of the newest chats; the task store holds more, in no useful order.
 */
export interface RecentPages {
  ids: string[];
  cursor: string | null;
}

/** One server read: the chats' ids and the cursor onward. */
export interface RecentPage {
  ids: string[];
  nextCursor: string | null;
}

/**
 * How many of these ids the launcher can render now: the task store may have dropped some
 * (archived, deleted) since the page landed, and those rows must not count as covered.
 */
function renderableCount(ids: readonly string[]): number {
  const held = new Set(useTaskStore.getState().tasks.map((task) => task.id));
  return ids.reduce((count, id) => count + (held.has(id) ? 1 : 0), 0);
}

/**
 * Read server pages, committing each as it lands, until `target` chats are covered or the
 * history ends. A page that does not move the cursor ends the walk instead of looping.
 * `pull` answers null once the caller is gone; the walk stops without committing.
 * `covered` counts the ids that still render (default: all of them), so chats removed since
 * they were read do not stop the walk short.
 */
export async function walkRecentPages(options: {
  target: number;
  from: RecentPages | null;
  covered?: (ids: readonly string[]) => number;
  pull: (cursor: string | null) => Promise<RecentPage | null>;
  commit: (pages: RecentPages) => void;
}): Promise<void> {
  const covered = options.covered ?? ((ids: readonly string[]) => ids.length);
  let pages = options.from;
  while (pages === null || (pages.cursor !== null && covered(pages.ids) < options.target)) {
    const read = await options.pull(pages?.cursor ?? null);
    if (read === null) return;
    const known = new Set(pages?.ids);
    pages = {
      ids: [...(pages?.ids ?? []), ...read.ids.filter((id) => !known.has(id))],
      cursor: read.nextCursor === (pages?.cursor ?? null) ? null : read.nextCursor,
    };
    options.commit(pages);
  }
}

/**
 * The chats the launcher lists once the first server page has landed: the server's own
 * order, never the task store's. A row always comes from the store, so a rename or archive
 * shows at once. `available` is how many rows the walk covered, so "View more" knows
 * whether it needs another page.
 */
export function pagedRecentRows(
  tasks: readonly Task[],
  pages: RecentPages,
  shown: number,
): { rows: Task[]; available: number } {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const all = pages.ids.flatMap((id) => byId.get(id) ?? []);
  return { rows: all.slice(0, shown), available: all.length };
}

/** "View more" shows once a server read has landed and either more is covered or the server has older chats; a failed read keeps it as "Retry". */
export function canViewMoreRecent(
  pages: RecentPages | null,
  available: number,
  shown: number,
  failed: boolean,
): boolean {
  return failed || (pages !== null && (available > shown || pages.cursor !== null));
}

export interface LauncherRecentChats {
  /** How many chats to list. */
  shown: number;
  /** The server-ordered run read so far; null until the first server page lands. */
  pages: RecentPages | null;
  loadingMore: boolean;
  /** The last read failed; the next click retries it. */
  failed: boolean;
  viewMore: () => void;
}

/**
 * The launcher's "Recent chats" paging. The newest page is read from the server on open,
 * so the list shows the user's actual newest chats rather than whatever the client last
 * cached; "View more" lists five more, reading the next server page only when the pages
 * already read run out. The hook owns the page run, so the order never depends on which
 * other chats the shared task store happens to hold.
 */
export function useLauncherRecentChats(userId: string | null): LauncherRecentChats {
  const ingestTaskPage = useTaskStore((state) => state.ingestTaskPage);
  const [shown, setShown] = useState(RECENT_PAGE_SIZE);
  const [pages, setPages] = useState<RecentPages | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const pagesRef = useRef<RecentPages | null>(null);
  const busyRef = useRef(false);
  // Bumped when the menu closes or the account changes; a read that left earlier is retired.
  const generationRef = useRef(0);

  const commit = useCallback((next: RecentPages | null) => {
    pagesRef.current = next;
    setPages(next);
  }, []);

  const run = useCallback(
    async (target: number): Promise<void> => {
      const generation = generationRef.current;
      const current = () => generation === generationRef.current;
      await walkRecentPages({
        target,
        from: pagesRef.current,
        covered: renderableCount,
        pull: async (cursor) => {
          const sequence = claimTaskFetchSequence();
          const page = await tasksApi.fetchTaskPage({
            scope: "mine",
            limit: SERVER_PAGE_SIZE,
            ...(cursor ? { cursor } : {}),
          });
          // A read that left for a closed menu or another account must not fill the store.
          if (!current()) return null;
          const rows = page.tasks.map(serverTaskToTask);
          // Chats not cached yet arrive without their read receipts: take the server's, as the
          // scoped store refreshes do, so a chat read on another device is not shown unread.
          useInboxReadStore
            .getState()
            .hydrateFromServer(rows.map((row) => ({ id: row.id, readActivityAt: row.readActivityAt })));
          // Same hand-off as Recents: the global store owns rename, archive and live updates.
          ingestTaskPage(rows, sequence);
          return { ids: rows.map((row) => row.id), nextCursor: page.nextCursor };
        },
        commit: (next) => {
          if (current()) commit(next);
        },
      });
    },
    [commit, ingestTaskPage],
  );

  useEffect(() => {
    generationRef.current += 1;
    busyRef.current = false;
    commit(null);
    setShown(RECENT_PAGE_SIZE);
    setLoadingMore(false);
    setFailed(false);
    if (userId) {
      const generation = generationRef.current;
      busyRef.current = true;
      // The chats already held stay listed if this read fails; "View more" then offers Retry.
      run(RECENT_PAGE_SIZE)
        .catch(() => {
          if (generation === generationRef.current) setFailed(true);
        })
        .finally(() => {
          if (generation === generationRef.current) busyRef.current = false;
        });
    }
    return () => {
      generationRef.current += 1;
    };
  }, [userId, run, commit]);

  const viewMore = useCallback(() => {
    if (busyRef.current) return;
    const target = shown + RECENT_PAGE_SIZE;
    const covered = pagesRef.current;
    if (covered !== null && (covered.cursor === null || renderableCount(covered.ids) >= target)) {
      setFailed(false);
      setShown(target);
      return;
    }
    const generation = generationRef.current;
    const current = () => generation === generationRef.current;
    busyRef.current = true;
    setLoadingMore(true);
    setFailed(false);
    run(target)
      .then(() => {
        if (current()) setShown(target);
      })
      .catch(() => {
        if (current()) setFailed(true);
      })
      .finally(() => {
        if (!current()) return;
        busyRef.current = false;
        setLoadingMore(false);
      });
  }, [shown, run]);

  return { shown, pages, loadingMore, failed, viewMore };
}
