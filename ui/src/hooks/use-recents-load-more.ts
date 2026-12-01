import { type RefObject, useCallback, useEffect, useState } from "react";

export interface RecentsLoadMoreOptions {
  /** The scrolling element the sentinel is measured against. */
  root: RefObject<HTMLElement | null>;
  /** The server offered another page. */
  hasMore: boolean;
  /** A further page is in flight. */
  loadingMore: boolean;
  /** The last page failed; the user retries by hand rather than by scrolling. */
  error: string | null;
  loadMore: () => void;
  /** Rows on screen. */
  rowCount: number;
  /**
   * Page only by the button. A filtered list ("Unread only") rarely fills the
   * screen, so an armed sentinel would stay in reach and walk the whole history.
   */
  manual?: boolean;
}

/** How far below the fold the sentinel starts the next page, so it lands before the user reaches the end. */
const LOAD_MORE_ROOT_MARGIN = "320px 0px";

/**
 * Infinite scroll for Recents: returns a ref callback for the sentinel below
 * the list. When the sentinel comes within `LOAD_MORE_ROOT_MARGIN` of the
 * scrolling root, the next page is asked for. No observer is armed while there
 * is no further page, a page is in flight, the last page failed, or paging is
 * manual.
 *
 * The observer is re-created whenever a page settles. An observer only reports
 * a change in intersection, so when a page lands without pushing the bottom out
 * of reach — a tall screen, rows that stay hidden, a scroll that arrived while
 * the list was still refreshing — the old observer stayed silent and left the
 * user parked on the button. A fresh one reports where the bottom is right now.
 *
 * The sentinel lives in state, not a ref: the observer has to be re-created
 * when the sentinel mounts (or moves to another element), and a ref assignment
 * does not re-render.
 */
export function useRecentsLoadMore({
  root,
  hasMore,
  loadingMore,
  error,
  loadMore,
  rowCount,
  manual = false,
}: RecentsLoadMoreOptions): (node: HTMLElement | null) => void {
  const [sentinel, setSentinel] = useState<HTMLElement | null>(null);
  const setSentinelRef = useCallback((node: HTMLElement | null) => {
    setSentinel(node);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `rowCount` is the trigger (a settled page); the body never reads it.
  useEffect(() => {
    if (manual || !sentinel || !hasMore || loadingMore || error !== null) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        loadMore();
      },
      { root: root.current, rootMargin: LOAD_MORE_ROOT_MARGIN },
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [manual, sentinel, hasMore, loadingMore, error, loadMore, root, rowCount]);

  return setSentinelRef;
}
