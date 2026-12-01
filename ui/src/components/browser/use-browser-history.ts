import { useCallback, useEffect, useState } from "react";
import { type BrowserHistoryEntry, searchBrowserHistory } from "../../api/browser";

const DEBOUNCE_MS = 150;
const EMPTY: BrowserHistoryEntry[] = [];

/**
 * The person's own history in this project matching `query` (newest first;
 * an empty query lists the most recent). A superseded query is aborted.
 */
export function useBrowserHistory(projectId: string | null, query: string, enabled: boolean, limit = 8) {
  const [entries, setEntries] = useState<BrowserHistoryEntry[]>(EMPTY);
  const [revision, setRevision] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: revision is the refetch trigger.
  useEffect(() => {
    if (!enabled || !projectId) {
      setEntries(EMPTY);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      searchBrowserHistory(projectId, query.trim(), limit, controller.signal)
        .then(setEntries)
        .catch((error: unknown) => {
          if (!controller.signal.aborted) console.warn("[browser] history search failed", error);
        });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [enabled, limit, projectId, query, revision]);

  const reload = useCallback(() => setRevision((value) => value + 1), []);
  return { entries, reload, clearLocal: () => setEntries(EMPTY) };
}
