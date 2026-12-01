import { useEffect } from "react";
import { useProjectStore } from "../stores/project-store";
import { useTabsStore } from "../stores/tabs-store";
import { useTaskStore } from "../stores/task-store";
import { tabTargetForRoute } from "./use-tab-route-sync";

/** Same-origin routes that render outside the tabbed shell, or are not app pages at all. */
const OUTSIDE_SHELL =
  /^\/(api|link|settings|admin|agent-v2|login|signup|connected-account|oauth|account-deletion|delete-account|pricing|downloads?|waitlist|verify-[^/]+|apps\/connected|invite|join|showcase|share|u|playground|design|docs)(\/|$)|^\/trends\/[^/]+\/preview$/;

/** The in-app route a click should open as a tab, or null to leave the click alone. */
export function modifierClickTabPath(event: MouseEvent, currentUrl: string): string | null {
  const opensTab = (event.button === 0 && (event.metaKey || event.ctrlKey)) || event.button === 1;
  if (event.defaultPrevented || !opensTab || event.altKey) return null;
  const target = event.target as Element | null;
  const anchor = typeof target?.closest === "function" ? target.closest<HTMLAnchorElement>("a[href]") : null;
  if (!anchor || anchor.hasAttribute("download")) return null;
  const href = anchor.getAttribute("href") ?? "";
  if (!href || href.startsWith("#")) return null;
  let url: URL;
  try {
    url = new URL(href, currentUrl);
  } catch {
    return null;
  }
  const current = new URL(currentUrl);
  if (url.origin !== current.origin) return null;
  // An in-page anchor is not a new place.
  if (url.pathname === current.pathname && url.search === current.search) return null;
  if (OUTSIDE_SHELL.test(url.pathname)) return null;
  return `${url.pathname}${url.search}`;
}

function titledTarget(path: string) {
  const [pathname = path, search] = path.split("?");
  const taskId = pathname.match(/^\/(?:tasks|agent-v2|inbox)\/([^/]+)$/)?.[1];
  const projectId = pathname.match(/^\/projects\/([^/]+)/)?.[1];
  const task = taskId ? useTaskStore.getState().tasks.find((item) => item.id === taskId) : null;
  const project = projectId ? useProjectStore.getState().projects.find((item) => item.id === projectId) : null;
  return tabTargetForRoute(
    pathname,
    search ? `?${search}` : "",
    task?.title?.trim() || task?.brief?.trim() || null,
    project?.name ?? null,
  );
}

/**
 * Cmd/Ctrl+click or middle-click on any in-app link opens it as an in-app tab
 * in the background, the way a browser opens a new tab; adding Shift switches
 * to it. Links to other sites and pages outside the shell keep the browser's
 * behaviour. Enabled where the tab strip is (wide viewports).
 */
export function useModifierClickTabs(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const handle = (event: MouseEvent) => {
      // A plain click is never ours; leave it before touching anything else.
      if (!(event.metaKey || event.ctrlKey || event.button === 1)) return;
      const currentUrl = window.location?.href;
      if (!currentUrl) return;
      const path = modifierClickTabPath(event, currentUrl);
      if (!path) return;
      event.preventDefault();
      useTabsStore.getState().openTab(titledTarget(path), { background: !event.shiftKey });
    };
    // Capture runs before React Router's Link, which would otherwise hand the
    // click to the browser as a new browser tab.
    document.addEventListener("click", handle, true);
    document.addEventListener("auxclick", handle, true);
    return () => {
      document.removeEventListener("click", handle, true);
      document.removeEventListener("auxclick", handle, true);
    };
  }, [enabled]);
}
