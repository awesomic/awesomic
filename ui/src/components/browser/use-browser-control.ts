import { type RefObject, useCallback, useEffect, useState } from "react";
import type { BrowserTab } from "../../api/browser";
import { type BrowserViewerMessage, USER_CONTROL_HOLD_MS } from "../../lib/browser-contract";
import type { BrowserViewportHandle } from "./BrowserViewport";
import { takeOverMessage } from "./browser-input";
import { useBrowserStore } from "./browser-store";
import { type BrowserControl, browserControl } from "./browser-view-state";

function useTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

const holdUntil = () => new Date(Date.now() + USER_CONTROL_HOLD_MS).toISOString();

/**
 * Who drives the tab — the agent's recent actions, or the person's 20 s hold —
 * and the person's ways to change it. Ticks only while it matters.
 */
export function useBrowserControl({
  tabId,
  tab,
  send,
  viewportRef,
}: {
  tabId: string;
  tab: BrowserTab | null;
  send: (message: BrowserViewerMessage) => void;
  viewportRef: RefObject<BrowserViewportHandle | null>;
}): { control: BrowserControl; takeControl: () => void; takeOver: () => void; giveBack: () => void } {
  const now = useTicker(Boolean(tab?.agentActiveAt || tab?.userControlUntil));
  const control = browserControl(tab, now);

  // Input while the agent drives takes the tab for the hold, as the host does.
  const takeControl = useCallback(() => {
    const current = useBrowserStore.getState().tabs[tabId];
    if (!current || browserControl(current, Date.now()) !== "agent") return;
    useBrowserStore.getState().patchTab(tabId, { userControlUntil: holdUntil() });
  }, [tabId]);
  const takeOver = () => {
    send(takeOverMessage());
    useBrowserStore.getState().patchTab(tabId, { userControlUntil: holdUntil() });
    viewportRef.current?.focus();
  };
  const giveBack = () => {
    send({ type: "give_back" });
    useBrowserStore.getState().patchTab(tabId, { userControlUntil: null });
  };
  return { control, takeControl, takeOver, giveBack };
}
