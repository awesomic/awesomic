import { useCallback, useEffect, useRef, useState } from "react";
import { fetchHome, HOME_COLUMNS, type HomeColumn } from "../../api/home";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { useAuthStore } from "../../stores/auth-store";
import { HOME_TASK_SOURCE_SWITCH } from "../home/home-task-source";
import {
  applyLoadMore,
  homeSourceParam,
  type MyTasksRailPrefs,
  type MyTasksSource,
  parseMyTasksRailPrefs,
  type RailColumns,
  railColumnsFromHome,
  serializeMyTasksRailPrefs,
  toggleColumn,
} from "./my-tasks-rail-model";

/** The same pace as the My tasks board, which reads `/home` every 20 seconds. */
const MY_TASKS_RAIL_POLL_MS = 20_000;

function readPrefs(): MyTasksRailPrefs {
  try {
    return parseMyTasksRailPrefs(localStorage.getItem(STORAGE_KEYS.myTasksRail));
  } catch {
    return parseMyTasksRailPrefs(null);
  }
}

function writePrefs(prefs: MyTasksRailPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEYS.myTasksRail, serializeMyTasksRailPrefs(prefs));
  } catch {
    // A refused write only loses the remembered state.
  }
}

type PerSource<T> = Partial<Record<MyTasksSource, T>>;
type ColumnFlags = Partial<Record<HomeColumn, boolean>>;

/** What the sidebar shows, owned by one signed-in principal: a different one never sees it. */
interface RailData {
  key: string;
  bySource: PerSource<RailColumns>;
  failed: PerSource<boolean>;
  loadingMore: PerSource<ColumnFlags>;
  moreFailed: PerSource<ColumnFlags>;
}

const emptyData = (key: string): RailData => ({ key, bySource: {}, failed: {}, loadingMore: {}, moreFailed: {} });

/** What the reads of one principal share. A new principal gets a new scope, and jobs of the old one notice theirs is no longer current. */
interface RailScope {
  key: string;
  loaded: PerSource<RailColumns>;
  queue: PerSource<Promise<void>>;
  readQueued: PerSource<boolean>;
}

const newScope = (key: string): RailScope => ({ key, loaded: {}, queue: {}, readQueued: {} });

/**
 * The sidebar's My tasks section: what is open, which tab (All / Agent / Human) is chosen, and the tasks
 * of each column for that tab. Nothing is read while the section is closed. Each tab keeps its own
 * columns and its own paging state, so switching back and forth shows the last answer at once while a
 * fresh one loads.
 *
 * Reads and "Show more" of one tab run one after another, never side by side, so a late page can never
 * undo a newer refresh. A refresh reads the first page of every column and then the pages the person had
 * already opened, so a task that moved or appeared shifts every page consistently.
 *
 * Everything read belongs to the signed-in principal (user and access generation). When that changes, for
 * example when an admin takes over another account, the cached tasks are dropped at once and any read still
 * running for the old principal is ignored, so one account's task titles never show up for another.
 */
export function useMyTasksRail() {
  const viewerId = useAuthStore((s) => s.user?.id ?? null);
  const access = useAuthStore((s) => s.accessGeneration);
  const viewerKey = viewerId ? `${viewerId}:${access}` : "";
  const [prefs, setPrefs] = useState(readPrefs);
  const [stored, setStored] = useState(() => emptyData(viewerKey));
  const scope = useRef<RailScope>(newScope(viewerKey));
  if (scope.current.key !== viewerKey) scope.current = newScope(viewerKey);
  const data = stored.key === viewerKey ? stored : emptyData(viewerKey);
  const mounted = useRef(true);
  const { open } = prefs;
  // Without the Agent / Human switch (no Talent mode) the section lists agent tasks only.
  const source: MyTasksSource = HOME_TASK_SOURCE_SWITCH ? prefs.source : "agent";
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** Applies a change to the data of `owner`, unless that principal is no longer the signed-in one. */
  const patch = useCallback((owner: RailScope, change: (current: RailData) => RailData) => {
    if (!mounted.current || scope.current !== owner) return;
    setStored((current) => change(current.key === owner.key ? current : emptyData(owner.key)));
  }, []);

  const update = useCallback((next: Partial<MyTasksRailPrefs>) => {
    setPrefs((current) => {
      const merged = { ...current, ...next };
      writePrefs(merged);
      return merged;
    });
  }, []);

  /** One job at a time per tab. */
  const enqueue = useCallback((owner: RailScope, tab: MyTasksSource, job: () => Promise<void>): Promise<void> => {
    const next = (owner.queue[tab] ?? Promise.resolve()).then(job);
    owner.queue[tab] = next;
    return next;
  }, []);

  const commit = useCallback(
    (owner: RailScope, tab: MyTasksSource, columns: RailColumns) => {
      owner.loaded[tab] = columns;
      patch(owner, (current) => ({ ...current, bySource: { ...current.bySource, [tab]: columns } }));
    },
    [patch],
  );

  const read = useCallback(
    (owner: RailScope, tab: MyTasksSource): Promise<void> => {
      // A read already waiting for its turn is the fresh one; a second would only repeat it.
      if (owner.readQueued[tab]) return owner.queue[tab] ?? Promise.resolve();
      owner.readQueued[tab] = true;
      return enqueue(owner, tab, async () => {
        owner.readQueued[tab] = false;
        // A section that was closed, a sidebar that went away, or a principal that signed out or was
        // replaced while this read waited needs no answer.
        const wanted = () => mounted.current && openRef.current && scope.current === owner && owner.key !== "";
        if (!wanted()) return;
        const source = homeSourceParam(tab);
        try {
          let columns = railColumnsFromHome(await fetchHome(undefined, undefined, source));
          for (const column of HOME_COLUMNS) {
            const pagesOpened = owner.loaded[tab]?.[column].pages ?? 1;
            for (let opened = 1; opened < pagesOpened; opened++) {
              const cursor = columns[column].nextCursor;
              if (!cursor) break;
              // Closed or gone half way: keep what was shown, with its page counts, for the next open.
              if (!wanted()) return;
              columns = applyLoadMore(
                columns,
                column,
                railColumnsFromHome(await fetchHome(column, cursor, source))[column],
              );
            }
          }
          commit(owner, tab, columns);
          patch(owner, (current) => ({ ...current, failed: { ...current.failed, [tab]: false } }));
        } catch {
          patch(owner, (current) => ({ ...current, failed: { ...current.failed, [tab]: true } }));
        }
      });
    },
    [enqueue, commit, patch],
  );

  // Open: read the chosen tab now, then keep it fresh while the page is visible and when it comes back.
  // A new principal restarts this, so the first read after a switch is the new account's.
  useEffect(() => {
    if (!open || !viewerKey) return;
    const owner = scope.current;
    void read(owner, source);
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void read(owner, source);
    }, MY_TASKS_RAIL_POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void read(owner, source);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [open, source, viewerKey, read]);

  const setFlag = useCallback(
    (owner: RailScope, key: "loadingMore" | "moreFailed", tab: MyTasksSource, column: HomeColumn, value: boolean) =>
      patch(owner, (current) => ({
        ...current,
        [key]: { ...current[key], [tab]: { ...current[key][tab], [column]: value } },
      })),
    [patch],
  );

  const loadMore = useCallback(
    (column: HomeColumn): Promise<void> => {
      const tab = source;
      const owner = scope.current;
      setFlag(owner, "loadingMore", tab, column, true);
      setFlag(owner, "moreFailed", tab, column, false);
      return enqueue(owner, tab, async () => {
        try {
          if (!mounted.current || scope.current !== owner) return;
          // The cursor is read when the job runs, after any refresh queued before it.
          const cursor = owner.loaded[tab]?.[column].nextCursor;
          const current = owner.loaded[tab];
          if (cursor && current) {
            const page = railColumnsFromHome(await fetchHome(column, cursor, homeSourceParam(tab)))[column];
            commit(owner, tab, applyLoadMore(current, column, page));
          }
        } catch {
          setFlag(owner, "moreFailed", tab, column, true);
        } finally {
          setFlag(owner, "loadingMore", tab, column, false);
        }
      });
    },
    [source, enqueue, commit, setFlag],
  );

  const columns = data.bySource[source] ?? null;
  return {
    open,
    setOpen: (next: boolean) => update({ open: next }),
    source,
    setSource: (next: MyTasksSource) => update({ source: next }),
    openColumns: prefs.openColumns,
    toggleColumn: (column: HomeColumn) => update({ openColumns: toggleColumn(prefs.openColumns, column) }),
    /** Null until the first answer for this tab. */
    columns,
    /** The last read of this tab failed. With `columns` still null nothing can be shown but Retry. */
    failed: data.failed[source] === true,
    retry: () => void read(scope.current, source),
    loadMore,
    loadingMore: data.loadingMore[source] ?? {},
    moreFailed: data.moreFailed[source] ?? {},
  };
}
