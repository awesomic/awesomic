import { useCallback, useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
import { toast } from "sonner";
import {
  type ProjectEventEnvelope,
  parseBrowserTabsChangedEvent,
  useProjectEvents,
} from "../../hooks/useProjectEvents";
import { useAuthStore } from "../../stores/auth-store";
import { useProjectStore } from "../../stores/project-store";
import { useTabsStore } from "../../stores/tabs-store";
import { useTaskStore } from "../../stores/task-store";
import { menuProjectId } from "../tabs/TabLauncher";
import { ConfirmDialog } from "../ui";
import { displayHost } from "./browser-address";
import { refreshBrowserSession } from "./browser-session";
import { useBrowserStore } from "./browser-store";
import { browserTabTarget, focusBrowserTab, installBrowserCloseGuard } from "./browser-tabs";
import { BROWSER_COPY, closeNeedsConfirm } from "./browser-view-state";

/**
 * The shell's side of browser tabs, mounted once: it owns closing (remote
 * close + the agent confirm) and listens to the current project's
 * `browser_tabs_changed` hint. When the person's agent opens a tab, the tab
 * joins the strip without taking the window, with a small toast to open it.
 */
export function BrowserShellHost() {
  const location = useLocation();
  const tasks = useTaskStore((state) => state.tasks);
  const storedProjectId = useProjectStore((state) => state.activeProjectId);
  const projectId = menuProjectId(location.pathname, tasks, storedProjectId);
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const closeConfirm = useBrowserStore((state) => state.closeConfirm);
  const setCloseConfirm = useBrowserStore((state) => state.setCloseConfirm);
  /** Remote tabs this window has already seen, per project; only newer ones are announced. */
  const seen = useRef(new Map<string, Set<string>>());

  useEffect(() => installBrowserCloseGuard(), []);

  const surfaceAgentTabs = useCallback((id: string, announce: boolean) => {
    const { projectTabs, tabs } = useBrowserStore.getState();
    const known = seen.current.get(id) ?? new Set<string>();
    seen.current.set(id, known);
    for (const tabId of projectTabs[id] ?? []) {
      if (known.has(tabId)) continue;
      known.add(tabId);
      const tab = tabs[tabId];
      if (!announce || !tab || !closeNeedsConfirm(tab, Date.now())) continue;
      const target = browserTabTarget(id, tabId, tab.title || displayHost(tab.url));
      if (useTabsStore.getState().tabs.some((local) => local.path === target.path)) continue;
      useTabsStore.getState().openTab(target, { background: true, keepActive: true });
      const host = displayHost(tab.url) || "a new tab";
      toast(`Your agent opened ${host}`, {
        action: { label: "Open", onClick: () => focusBrowserTab(id, tabId, tab.title) },
      });
    }
  }, []);

  // The first read of a project's tabs is the baseline: tabs that were already open are not news.
  useEffect(() => {
    if (!projectId || !userId) return;
    void refreshBrowserSession(projectId).then(() => surfaceAgentTabs(projectId, false));
  }, [projectId, surfaceAgentTabs, userId]);

  const onEvent = useCallback(
    (envelope: ProjectEventEnvelope) => {
      const event = parseBrowserTabsChangedEvent(envelope);
      if (!event || !projectId || !userId) return;
      // Every member hears the hint; only the owner's devices have tabs to update.
      if (event.ownerUserId !== userId.toLowerCase() || event.projectId !== projectId.toLowerCase()) return;
      void refreshBrowserSession(projectId).then(() => surfaceAgentTabs(projectId, true));
    },
    [projectId, surfaceAgentTabs, userId],
  );
  useProjectEvents(projectId, onEvent, Boolean(projectId && userId));

  return (
    <ConfirmDialog
      open={closeConfirm !== null}
      onOpenChange={(open) => !open && setCloseConfirm(null)}
      title={closeConfirm?.host ? `Close ${closeConfirm.host}?` : "Close this tab?"}
      description={BROWSER_COPY.closeAgentTab}
      confirmLabel="Close tab"
      destructive
      onConfirm={() => {
        if (closeConfirm) useTabsStore.getState().closeTab(closeConfirm.localTabId, { confirmed: true });
        setCloseConfirm(null);
      }}
    />
  );
}
