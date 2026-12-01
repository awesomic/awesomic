import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { browserErrorCode, closeBrowserTab, openBrowserTab } from "../../api/browser";
import { browserTabPath } from "../../lib/browser-contract";
import { hostOf } from "./browser-address";
import { useBrowserStore } from "./browser-store";

/** Placeholder tabs whose remote tab is being created, so a re-render never creates two. */
const creating = new Set<string>();

/**
 * A tab the person asked for starts under a placeholder id: once the browser is
 * ready, create it on the project's computer and move this tab to its real id.
 * `retry` starts a new attempt after a failure; `startedAt` is when the current
 * attempt began, so the starting panel counts real time. `blocked` is the host
 * when Awesomic refused the address itself (no retry can open it).
 */
export function useBrowserTabCreation({
  projectId,
  tabId,
  ready,
}: {
  projectId: string;
  tabId: string;
  ready: boolean;
}): { failed: boolean; blocked: string | null; retry: () => void; startedAt: number } {
  const navigate = useNavigate();
  const pending = useBrowserStore((state) => state.pending[tabId]);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [startedAt, setStartedAt] = useState(() => Date.now());

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the retry trigger.
  useEffect(() => {
    if (!pending || !ready || creating.has(tabId)) return;
    creating.add(tabId);
    openBrowserTab(projectId, pending.url)
      .then((created) => {
        const store = useBrowserStore.getState();
        store.upsertTab(projectId, created);
        const stillOpen = store.pending[tabId] !== undefined;
        store.setPending(tabId, null);
        if (!stillOpen) {
          // Closed while it was being created: do not leave it behind on the computer.
          closeBrowserTab(projectId, created.tabId).catch((error: unknown) =>
            console.warn("[browser] closing a tab closed during creation failed", error),
          );
          store.forgetTab(projectId, created.tabId);
          return;
        }
        navigate(browserTabPath(projectId, created.tabId), { replace: true });
      })
      .catch((error: unknown) => {
        console.warn("[browser] opening a tab failed", error);
        const code = browserErrorCode(error);
        if (code === "browser_capacity")
          useBrowserStore.getState().setSessionView(projectId, { status: "unavailable", reason: "capacity" });
        if (code === "browser_address_blocked") setBlocked(hostOf(pending.url));
        setFailed(true);
      })
      .finally(() => creating.delete(tabId));
  }, [attempt, navigate, pending, projectId, ready, tabId]);

  const retry = useCallback(() => {
    setFailed(false);
    setBlocked(null);
    setStartedAt(Date.now());
    setAttempt((current) => current + 1);
  }, []);

  return { failed, blocked, retry, startedAt };
}
