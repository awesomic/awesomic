import { useCallback, useEffect, useRef, useState } from "react";
import { refreshBrowserSession } from "./browser-session";
import { useBrowserStore } from "./browser-store";
import { reconnectDelay } from "./browser-view-state";
import type { BrowserStreamStatus } from "./use-browser-stream";

/** The wait before reconnecting after the `attempt`-th lost host in a row: at once, then the stream's backoff. */
function hostGoneDelay(attempt: number): number | null {
  return attempt === 0 ? 0 : reconnectDelay(attempt - 1);
}

/** Whether the page is on screen; follows `visibilitychange`. */
function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    const update = () => setVisible(document.visibilityState === "visible");
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

/**
 * When the stream ends: a closed tab is gone, a full computer says so, and a
 * lost browser host is started again and the stream reconnected once the start
 * answers (a start that finds the browser already ready changes nothing else
 * the stream watches). Lost hosts in a row back off like dropped streams, then
 * wait for the person's Reconnect. A lost host is only started again while the
 * page is on screen: a hidden tab (the browser closed while idle) waits until
 * the person comes back instead of keeping the computer awake. Each failed reconnect re-reads the tab list
 * (never a wake), so a tab the computer no longer has shows as closed instead
 * of retrying forever.
 */
export function useStreamRecovery({
  projectId,
  tabId,
  status,
  start,
  reconnect,
}: {
  projectId: string;
  tabId: string;
  status: BrowserStreamStatus;
  start: () => Promise<unknown>;
  reconnect: () => void;
}): { hostGoneSpent: boolean; reconnectByHand: () => void } {
  const hostGoneAttempt = useRef(0);
  const [hostGoneSpent, setHostGoneSpent] = useState(false);
  const statusRef = useRef(status.kind);
  statusRef.current = status.kind;
  const visible = usePageVisible();

  useEffect(() => {
    if (status.kind === "open") {
      hostGoneAttempt.current = 0;
      setHostGoneSpent(false);
    }
    if (status.kind === "closed") useBrowserStore.getState().markGone(tabId);
    if (status.kind === "capacity")
      useBrowserStore.getState().setSessionView(projectId, { status: "unavailable", reason: "capacity" });
  }, [projectId, status.kind, tabId]);

  useEffect(() => {
    if (status.kind !== "host_gone" || !visible) return;
    const attempt = hostGoneAttempt.current;
    const delay = hostGoneDelay(attempt);
    if (delay === null) {
      setHostGoneSpent(true);
      return;
    }
    hostGoneAttempt.current = attempt + 1;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    void start().then(() => {
      if (cancelled) return;
      timer = setTimeout(() => {
        // The stream may have come back on its own (the start passed through `starting`).
        if (!cancelled && statusRef.current === "host_gone") reconnect();
      }, delay);
    });
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [reconnect, start, status.kind, visible]);

  const disconnectAttempt = status.kind === "disconnected" ? status.attempt : null;
  useEffect(() => {
    if (disconnectAttempt !== null) void refreshBrowserSession(projectId);
  }, [disconnectAttempt, projectId]);

  /** The person's Reconnect: a fresh round, after a lost host too. */
  const reconnectByHand = useCallback(() => {
    hostGoneAttempt.current = 0;
    setHostGoneSpent(false);
    if (statusRef.current === "host_gone") void start().then(reconnect);
    else reconnect();
  }, [reconnect, start]);

  return { hostGoneSpent, reconnectByHand };
}
