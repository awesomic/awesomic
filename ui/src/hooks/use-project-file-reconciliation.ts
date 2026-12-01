import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentSessionStatus } from "../api/agent-session";

export const RUNNING_PROJECT_FILE_RECONCILIATION_DELAYS_MS = [750] as const;
export const TERMINAL_PROJECT_FILE_RECONCILIATION_DELAYS_MS = [0, 1500, 4000, 8000] as const;

export function projectFileReconciliationDelays(status: AgentSessionStatus | null): readonly number[] {
  if (status === "running") return RUNNING_PROJECT_FILE_RECONCILIATION_DELAYS_MS;
  if (status === null || status === "queued" || status === "awaiting_user") return [];
  return TERMINAL_PROJECT_FILE_RECONCILIATION_DELAYS_MS;
}

export interface CoalescedProjectFileRefresh {
  request: () => void;
  activate: () => void;
  dispose: () => void;
}

/**
 * Collapses any number of duplicate readiness events into one in-flight
 * refresh and, if another signal arrives during it, one queued follow-up.
 */
export function createCoalescedProjectFileRefresh(
  refreshFiles: () => Promise<void>,
  onRefreshStart: () => void,
  onRefreshError: (error: unknown) => void = (error) => {
    console.warn("[project-files] reconciliation refresh failed", error);
  },
  onRefreshSettled: () => void = () => undefined,
): CoalescedProjectFileRefresh {
  let disposed = false;
  let inFlight = false;
  let queued = false;

  const request = () => {
    if (disposed) return;
    queued = true;
    if (inFlight) return;
    inFlight = true;

    void (async () => {
      try {
        while (queued && !disposed) {
          queued = false;
          onRefreshStart();
          try {
            await refreshFiles();
          } catch (error) {
            onRefreshError(error);
          } finally {
            onRefreshSettled();
          }
        }
      } finally {
        inFlight = false;
      }
    })();
  };

  const dispose = () => {
    disposed = true;
    queued = false;
  };

  const activate = () => {
    disposed = false;
  };

  return { request, activate, dispose };
}

interface UseProjectFileReconciliationOptions {
  enabled: boolean;
  signalKey: string;
  status: AgentSessionStatus | null;
  refreshFiles: () => Promise<void>;
  onRefreshSettled?: () => void;
}

/**
 * Owns bounded terminal reconciliation and event-driven refresh coalescing.
 * Duplicate project events may queue one follow-up, but never start a second
 * authorized project-file request while one is already in flight.
 */
export function useProjectFileReconciliation({
  enabled,
  signalKey,
  status,
  refreshFiles,
  onRefreshSettled,
}: UseProjectFileReconciliationOptions): {
  refreshVersion: number;
  reconcileNow: () => void;
} {
  const [refreshVersion, setRefreshVersion] = useState(0);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const refreshFilesRef = useRef(refreshFiles);
  refreshFilesRef.current = refreshFiles;
  const onRefreshSettledRef = useRef(onRefreshSettled);
  onRefreshSettledRef.current = onRefreshSettled;
  const baselineRef = useRef<{ signalKey: string; status: AgentSessionStatus | null } | null>(null);
  const reconcilerRef = useRef<CoalescedProjectFileRefresh | null>(null);
  if (!reconcilerRef.current) {
    reconcilerRef.current = createCoalescedProjectFileRefresh(
      () => refreshFilesRef.current(),
      () => setRefreshVersion((version) => version + 1),
      undefined,
      () => onRefreshSettledRef.current?.(),
    );
  }

  useEffect(() => {
    reconcilerRef.current?.activate();
    return () => reconcilerRef.current?.dispose();
  }, []);

  const reconcileNow = useCallback(() => {
    if (!enabledRef.current) return;
    reconcilerRef.current?.request();
  }, []);

  useEffect(() => {
    if (!enabled) {
      baselineRef.current = null;
      return;
    }
    if (baselineRef.current === null) {
      baselineRef.current = { signalKey, status };
      return;
    }
    if (baselineRef.current.signalKey === signalKey && baselineRef.current.status === status) return;
    baselineRef.current = { signalKey, status };
    if (signalKey === "0:0") return;
    const timers = projectFileReconciliationDelays(status).map((delay) => window.setTimeout(reconcileNow, delay));
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [enabled, reconcileNow, signalKey, status]);

  return { refreshVersion, reconcileNow };
}
