import { toast } from "sonner";
import { browserErrorCode, closeBrowserTab } from "../../api/browser";
import { browserTabPath, isBrowserTabId, parseBrowserTabPath } from "../../lib/browser-contract";
import { registerTabCloseGuard, type TabDescriptor, type TabTarget, useTabsStore } from "../../stores/tabs-store";
import { uuid } from "../../utils/uuid";
import { displayHost, NEW_TAB_URL } from "./browser-address";
import { BROWSER_TABS_OFFERED } from "./browser-offered";
import { useBrowserStore } from "./browser-store";
import { closeNeedsConfirm } from "./browser-view-state";

/**
 * Opening, focusing and closing browser tabs. The project's computer names
 * every tab, so a tab the person asks for starts under a local placeholder id
 * with the address it should load; the page creates the real tab and moves
 * itself to the real id.
 */

/** Whether browser tabs are offered here: inside a project, in an app that runs them. */
export function browserTabsShown(
  projectId: string | null | undefined,
  offered: boolean = BROWSER_TABS_OFFERED,
): projectId is string {
  return Boolean(projectId) && offered;
}

export function browserTabTarget(projectId: string, tabId: string, title?: string): TabTarget {
  return { kind: "browser", path: browserTabPath(projectId, tabId), ...(title ? { title } : {}) };
}

/** Opens `url` (or a blank new tab) as a browser tab of this project, in front or beside the focused pane. */
export function openBrowserUrl(projectId: string, url: string = NEW_TAB_URL, options?: { split?: boolean }): void {
  const placeholder = uuid();
  useBrowserStore.getState().setPending(placeholder, { projectId, url });
  const target = browserTabTarget(projectId, placeholder, displayHost(url) || "New tab");
  if (options?.split && useTabsStore.getState().focusedPaneId) useTabsStore.getState().openTabInSplit(target, "right");
  else useTabsStore.getState().openTab(target);
}

/** Brings the local tab for this remote tab forward, or opens it — never a duplicate. */
export function focusBrowserTab(projectId: string, tabId: string, title?: string): void {
  useTabsStore.getState().openTab(browserTabTarget(projectId, tabId, title));
}

/** The project's most recent browser tab in this window, else its newest remote tab, else a new tab. */
export function openProjectBrowser(projectId: string): void {
  const local = [...useTabsStore.getState().tabs]
    .reverse()
    .find((tab) => tab.kind === "browser" && parseBrowserTabPath(tab.path)?.projectId === projectId.toLowerCase());
  if (local) {
    useTabsStore.getState().activateTab(local.id);
    return;
  }
  const { projectTabs, tabs, gone } = useBrowserStore.getState();
  const remoteId = [...(projectTabs[projectId] ?? [])].reverse().find((id) => !gone[id]);
  if (remoteId) focusBrowserTab(projectId, remoteId, tabs[remoteId]?.title);
  else openBrowserUrl(projectId);
}

const BROWSER_PROJECT_RE = /^\/projects\/([^/]+)\/browser(?:\/|$)/i;

/** The project a browser address names even when its tab part is broken, or null. */
export function projectOfBrowserPath(path: string): string | null {
  const id = BROWSER_PROJECT_RE.exec(path)?.[1];
  return id && isBrowserTabId(id) ? id.toLowerCase() : null;
}

/**
 * "Open a new tab" on an address that names no tab: a new tab in the project's
 * browser when the address names a project, else home. Never nothing.
 */
export function openInsteadOfBrokenBrowserPath(path: string, navigate: (to: string) => void): void {
  const projectId = projectOfBrowserPath(path);
  if (projectId) openBrowserUrl(projectId);
  else navigate("/");
}

function remoteOf(tab: TabDescriptor) {
  return tab.kind === "browser" ? parseBrowserTabPath(tab.path) : null;
}

/**
 * Closing a browser tab closes its remote tab too — after a confirm when the
 * agent used it within the last minute. A placeholder still being created has
 * no remote tab yet; its page closes the late one when it lands.
 */
export function installBrowserCloseGuard(): () => void {
  return registerTabCloseGuard("browser", {
    shouldConfirm: (tab) => {
      const remote = remoteOf(tab);
      return remote ? closeNeedsConfirm(useBrowserStore.getState().tabs[remote.tabId], Date.now()) : false;
    },
    confirm: (tab) => {
      const remote = remoteOf(tab);
      if (!remote) return;
      const meta = useBrowserStore.getState().tabs[remote.tabId];
      useBrowserStore.getState().setCloseConfirm({
        localTabId: tab.id,
        projectId: remote.projectId,
        tabId: remote.tabId,
        host: meta ? displayHost(meta.url) : "",
      });
    },
    closed: (tab) => {
      const remote = remoteOf(tab);
      if (!remote) return;
      const store = useBrowserStore.getState();
      if (store.pending[remote.tabId]) {
        store.setPending(remote.tabId, null);
        return;
      }
      if (store.gone[remote.tabId]) return;
      store.forgetTab(remote.projectId, remote.tabId);
      closeBrowserTab(remote.projectId, remote.tabId).catch((error: unknown) => {
        // Already gone on the computer: closing it is done.
        if (browserErrorCode(error) === "browser_tab_not_found") return;
        console.warn("[browser] closing the remote tab failed", error);
        toast.error("Couldn't close that tab on the project's computer. It may stay open there.");
      });
    },
  });
}
