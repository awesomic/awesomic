import { useCallback, useEffect, useMemo, useRef } from "react";

/**
 * One live request at a time, stoppable (#4710). `begin()` aborts the request
 * before it and hands out the new one's signal; the live request is aborted
 * when `resetKey` changes (the caller moved to another task) and when the
 * component unmounts (the page closed). A request left behind therefore stops
 * on the server too, instead of finishing work nobody reads.
 */
export interface AbortableRequest {
  /** Aborts the request before it, and returns the signal of the one starting now. */
  begin: () => AbortSignal;
  /** The live request's signal, if one began. */
  signal: () => AbortSignal | undefined;
}

export function useAbortableRequest(resetKey: unknown): AbortableRequest {
  const controllerRef = useRef<AbortController | null>(null);

  // The cleanup runs when the key changes and on unmount: both leave the live request behind.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key is the trigger, not a value read.
  useEffect(
    () => () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
    },
    [resetKey],
  );

  const begin = useCallback((): AbortSignal => {
    controllerRef.current?.abort();
    controllerRef.current = new AbortController();
    return controllerRef.current.signal;
  }, []);
  const signal = useCallback((): AbortSignal | undefined => controllerRef.current?.signal, []);

  return useMemo(() => ({ begin, signal }), [begin, signal]);
}
