import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchHome, HOME_COLUMNS, type HomeColumn, type HomeResponse, type HomeTask, homeColumnKey } from "@/api/home";
import { HOME_BOARD_STALE_EVENT } from "@/lib/home-board-stale";
import { moveTaskToColumn, removeTaskFromColumns } from "@/lib/home-task-moves";
import type { HomeTaskSource } from "./home-task-source";

const HOME_POLL_MS = 20_000;
const DELAYED_AFTER_MS = 120_000;
export const HOME_TASK_MENU_CHANGE_EVENT = "home-task-menu-change";

const EMPTY_PAGE = { items: [] as HomeTask[], total: 0, nextCursor: null as string | null };
const EMPTY_COLUMNS: HomeResponse["columns"] = {
  onHold: EMPTY_PAGE,
  active: EMPTY_PAGE,
  done: EMPTY_PAGE,
};

type ColumnRequestState = Record<HomeColumn, boolean>;
type ColumnErrorState = Record<HomeColumn, boolean>;

const EMPTY_REQUEST_STATE: ColumnRequestState = { on_hold: false, active: false, done: false };
const EMPTY_ERROR_STATE: ColumnErrorState = { on_hold: false, active: false, done: false };

function focusedTaskId(): string | null {
  if (typeof document === "undefined") return null;
  return document.activeElement?.closest<HTMLElement>("[data-task-id]")?.dataset.taskId ?? null;
}

function restoreTaskFocus(taskId: string | null): void {
  if (!taskId || typeof document === "undefined") return;
  requestAnimationFrame(() => {
    const card = [...document.querySelectorAll<HTMLElement>("[data-task-id]")].find(
      (candidate) => candidate.dataset.taskId === taskId,
    );
    card?.querySelector<HTMLElement>("[data-task-link]")?.focus({ preventScroll: true });
  });
}

function mergeColumnPage(current: HomeTask[], incoming: HomeTask[]): HomeTask[] {
  const byId = new Map(current.map((task) => [task.id, task]));
  for (const task of incoming) byId.set(task.id, task);
  return [...byId.values()];
}

export function retainProtectedTask(
  current: HomeResponse["columns"],
  incoming: HomeResponse["columns"],
  taskId: string | null,
): HomeResponse["columns"] {
  if (!taskId) return incoming;
  const currentColumn = HOME_COLUMNS.find((column) =>
    current[homeColumnKey(column)].items.some((task) => task.id === taskId),
  );
  const incomingColumn = HOME_COLUMNS.find((column) =>
    incoming[homeColumnKey(column)].items.some((task) => task.id === taskId),
  );
  if (!currentColumn || !incomingColumn || currentColumn === incomingColumn) return incoming;
  const retainedTask = current[homeColumnKey(currentColumn)].items.find((task) => task.id === taskId);
  const movedTask = incoming[homeColumnKey(incomingColumn)].items.find((task) => task.id === taskId);
  if (!retainedTask || !movedTask) return incoming;
  const next = structuredClone(incoming);
  for (const column of HOME_COLUMNS) {
    const key = homeColumnKey(column);
    next[key].items = next[key].items.filter((task) => task.id !== taskId);
  }
  next[homeColumnKey(currentColumn)].items.unshift({ ...retainedTask, ...movedTask, column: currentColumn });
  return next;
}

/** `releaseTaskId`: this card's move is the customer's own doing (Start task), so focus must not hold it back. */
export interface HomeRefreshOptions {
  releaseTaskId?: string;
}

export function useHome(source: HomeTaskSource) {
  const [columns, setColumns] = useState<HomeResponse["columns"]>(EMPTY_COLUMNS);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  // A read of the current source has succeeded: an empty board is then really empty, not a failed load.
  const [boardLoaded, setBoardLoaded] = useState(false);
  const [loadingMore, setLoadingMore] = useState<ColumnRequestState>(EMPTY_REQUEST_STATE);
  const [loadMoreError, setLoadMoreError] = useState<ColumnErrorState>(EMPTY_ERROR_STATE);
  const [lastSuccessfulAt, setLastSuccessfulAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now);
  const mountedRef = useRef(true);
  const refreshingRef = useRef(false);
  const columnsRef = useRef(columns);
  const menuTaskIdRef = useRef<string | null>(null);
  // A card the customer just moved: a poll that lands before the Marketplace answers must not
  // pull it back to its old column.
  const movingTaskIdRef = useRef<string | null>(null);
  // The hold is released only by a board read that started after the Marketplace answered, so a
  // poll already in flight (and so older than the move) cannot pull the card back for a moment.
  const moveSettledRef = useRef(false);
  const reloadQueuedRef = useRef(false);
  // A release asked for while a read was out: the queued read applies it.
  const queuedReleaseRef = useRef<string | undefined>(undefined);
  const deferredColumnsRef = useRef<HomeResponse["columns"] | null>(null);
  // Every read asks for the source chosen now. `switchRef` counts switches: a read started before
  // the latest one is superseded even when the switch has since come back to the same source.
  const sourceRef = useRef(source);
  const switchRef = useRef(0);
  columnsRef.current = columns;

  const load = useCallback(async (mode: "initial" | "refresh" = "refresh", options: HomeRefreshOptions = {}) => {
    if (refreshingRef.current) {
      // The read in flight may be older than what asked for this one: read once more after it.
      reloadQueuedRef.current = true;
      if (options.releaseTaskId) queuedReleaseRef.current = options.releaseTaskId;
      return;
    }
    refreshingRef.current = true;
    const releasesMove = moveSettledRef.current;
    moveSettledRef.current = false;
    const focusId = focusedTaskId();
    if (mode === "initial") setInitialLoading(true);
    // A read answers the source chosen when it started. Once the switch has moved on, its answer
    // or failure belongs to nobody: it must not touch the board, its error or its loading state.
    const requestedSource = sourceRef.current;
    const requestedSwitch = switchRef.current;
    const superseded = () => requestedSwitch !== switchRef.current;
    try {
      const response = await fetchHome(undefined, undefined, requestedSource);
      if (!mountedRef.current) return;
      if (superseded()) {
        reloadQueuedRef.current = true;
        return;
      }
      if (releasesMove) movingTaskIdRef.current = null;
      const focused = menuTaskIdRef.current ?? movingTaskIdRef.current ?? focusedTaskId();
      const protectedTaskId = focused === options.releaseTaskId ? null : focused;
      const presented = retainProtectedTask(columnsRef.current, response.columns, protectedTaskId);
      deferredColumnsRef.current = presented === response.columns ? null : response.columns;
      setColumns(presented);
      setInitialLoading(false);
      setBoardLoaded(true);
      setLastSuccessfulAt(Date.now());
      setNow(Date.now());
      setLoadError(false);
      restoreTaskFocus(focusId);
    } catch {
      if (!mountedRef.current) return;
      if (superseded()) {
        reloadQueuedRef.current = true;
        return;
      }
      setLoadError(true);
      setNow(Date.now());
      // Whichever mode asked (a switch's first read can run queued, as a refresh), the board stops
      // loading here, so the error and its Retry show instead of skeletons.
      setInitialLoading(false);
    } finally {
      if (releasesMove) movingTaskIdRef.current = null;
      refreshingRef.current = false;
      if (reloadQueuedRef.current && mountedRef.current) {
        reloadQueuedRef.current = false;
        const releaseTaskId = queuedReleaseRef.current;
        queuedReleaseRef.current = undefined;
        void load("refresh", releaseTaskId ? { releaseTaskId } : {});
      }
    }
  }, []);

  const loadMore = useCallback(
    async (column: HomeColumn) => {
      const key = homeColumnKey(column);
      const cursor = columns[key].nextCursor;
      if (!cursor || loadingMore[column]) return;
      setLoadingMore((current) => ({ ...current, [column]: true }));
      setLoadMoreError((current) => ({ ...current, [column]: false }));
      const requestedSource = sourceRef.current;
      const requestedSwitch = switchRef.current;
      const current = () => mountedRef.current && requestedSwitch === switchRef.current;
      try {
        const response = await fetchHome(column, cursor, requestedSource);
        if (!current()) return;
        const incoming = response.columns[key];
        setColumns((existing) => ({
          ...existing,
          [key]: { ...incoming, items: mergeColumnPage(existing[key].items, incoming.items) },
        }));
        setLastSuccessfulAt(Date.now());
      } catch {
        if (current()) setLoadMoreError((existing) => ({ ...existing, [column]: true }));
      } finally {
        // A page for a board the switch has since reset must not end the new board's Load more.
        if (current()) setLoadingMore((existing) => ({ ...existing, [column]: false }));
      }
    },
    [columns, loadingMore],
  );

  useEffect(() => {
    mountedRef.current = true;
    void load("initial");
    return () => {
      mountedRef.current = false;
    };
  }, [load]);

  // The switch moved: the other source's cards and cursors no longer apply, so show the loading
  // board and read the chosen source from its first page.
  useEffect(() => {
    if (sourceRef.current === source) return;
    sourceRef.current = source;
    switchRef.current += 1;
    deferredColumnsRef.current = null;
    setColumns(EMPTY_COLUMNS);
    setLoadingMore(EMPTY_REQUEST_STATE);
    setLoadMoreError(EMPTY_ERROR_STATE);
    setBoardLoaded(false);
    // The other side's sync time and error say nothing about this board.
    setLastSuccessfulAt(null);
    setLoadError(false);
    setInitialLoading(true);
    void load("initial");
  }, [load, source]);

  useEffect(() => {
    const flushDeferred = () => {
      window.setTimeout(() => {
        if (menuTaskIdRef.current || movingTaskIdRef.current || focusedTaskId()) return;
        const deferred = deferredColumnsRef.current;
        if (!deferred) return;
        deferredColumnsRef.current = null;
        setColumns(deferred);
      }, 0);
    };
    const onMenuChange = (event: Event) => {
      const detail = (event as CustomEvent<{ taskId: string; open: boolean }>).detail;
      menuTaskIdRef.current = detail.open ? detail.taskId : null;
      if (!detail.open) flushDeferred();
    };
    window.addEventListener(HOME_TASK_MENU_CHANGE_EVENT, onMenuChange);
    document.addEventListener("focusout", flushDeferred);
    return () => {
      window.removeEventListener(HOME_TASK_MENU_CHANGE_EVENT, onMenuChange);
      document.removeEventListener("focusout", flushDeferred);
    };
  }, []);

  useEffect(() => {
    const id = window.setInterval(() => {
      setNow(Date.now());
      if (!document.hidden) void load();
    }, HOME_POLL_MS);
    const onVisibilityChange = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    // An Undo from a chat page restores a card while the board is open: read it now, not at the next poll.
    const onStale = () => void load();
    window.addEventListener(HOME_BOARD_STALE_EVENT, onStale);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener(HOME_BOARD_STALE_EVENT, onStale);
    };
  }, [load]);

  const delayedMinutes = useMemo(() => {
    if (!loadError || lastSuccessfulAt === null || now - lastSuccessfulAt < DELAYED_AFTER_MS) return null;
    return Math.max(2, Math.floor((now - lastSuccessfulAt) / 60_000));
  }, [lastSuccessfulAt, loadError, now]);

  /** Shows a task in another column now (a move in flight, or its snap-back) and holds it there. */
  const showTaskInColumn = useCallback((taskId: string, column: HomeColumn) => {
    movingTaskIdRef.current = taskId;
    // A board read held back for focus is older than this move; applying it later would undo it.
    deferredColumnsRef.current = null;
    setColumns((current) => moveTaskToColumn(current, taskId, column));
  }, []);
  /** Drops an archived card now, before the server answers; `refresh` brings it back on undo or failure. */
  const removeTask = useCallback((taskId: string) => {
    deferredColumnsRef.current = null;
    setColumns((current) => removeTaskFromColumns(current, taskId));
  }, []);
  /** The Marketplace answered the move: release the hold and read the board as it now is. */
  const settleMove = useCallback(() => {
    moveSettledRef.current = true;
    void load();
  }, [load]);

  return {
    columns,
    showTaskInColumn,
    settleMove,
    removeTask,
    initialLoading,
    loadError,
    boardLoaded,
    delayedMinutes,
    loadingMore,
    loadMoreError,
    refresh: (options?: HomeRefreshOptions) => load("refresh", options),
    loadMore,
  };
}
