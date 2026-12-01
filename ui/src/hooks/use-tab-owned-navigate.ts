import { useCallback, useEffect, useRef } from "react";
import { type NavigateOptions, useLocation, useNavigate } from "react-router-dom";
import { isExplorePath } from "@/lib/new-task-path";
import { usePane } from "../components/tabs/pane-router";
import { paneOfTab } from "../stores/tabs-layout";
import { useTabsStore } from "../stores/tabs-store";
import { tabTargetForRoute } from "./use-tab-route-sync";

/** Navigation for work that spans an await.
 *
 *  `useNavigate` alone hands the router a bare path, so the tab layer can only
 *  guess which tab the route belongs to and picks whichever is active when the
 *  request lands. Switching tabs during the await therefore overwrites the tab
 *  the user moved to and strands the one they submitted from.
 *
 *  `begin()` captures the owning tab before the first await; calling the
 *  returned function afterwards lands the route in that tab whatever the user
 *  did meanwhile.
 *
 *  Work that lands while the standalone Explore composer (`/explore`, or legacy `/new`) is still on screen
 *  replaces that entry: the composer is spent once the chat exists, so Back from
 *  the new chat returns to wherever the user opened the composer from (usually
 *  Recents). */
export function useTabOwnedNavigate(): () => (to: string, options?: NavigateOptions) => void {
  const navigate = useNavigate();
  const { pathname: currentPathname } = useLocation();
  // Read when the work lands, not when it began: a user who left the composer
  // during the await keeps the entry they moved to.
  const currentPathnameRef = useRef(currentPathname);
  useEffect(() => {
    currentPathnameRef.current = currentPathname;
  }, [currentPathname]);
  const retargetTab = useTabsStore((state) => state.retargetTab);
  // In a split, the work belongs to the pane it started in, focused or not.
  // The shell's boot pane, before the first tab exists, has no tab id to own work.
  const paneTabId = usePane()?.tabId || null;

  return useCallback(() => {
    const ownerTabId = paneTabId ?? useTabsStore.getState().activeTabId;
    return (to, options) => {
      const [pathname = to, search] = to.split("?");
      const target = tabTargetForRoute(pathname, search ? `?${search}` : "");
      // The user left the pane this work began in. Its own navigate can no
      // longer move the window, so the store does: a pane still on screen takes
      // the result in place, without pulling focus back; a tab moved off screen
      // is brought back with it; a tab closed in the meantime reopens with it.
      const { activeTabId, layout, tabs, navigateTab, activateTab, openTab } = useTabsStore.getState();
      if (paneTabId && activeTabId !== paneTabId) {
        if (paneOfTab(layout, paneTabId)) navigateTab(paneTabId, target);
        else if (tabs.some((tab) => tab.id === paneTabId)) {
          navigateTab(paneTabId, target);
          activateTab(paneTabId);
        } else openTab(target);
        return;
      }
      if (ownerTabId) retargetTab(ownerTabId, target);
      const replace = isExplorePath(currentPathnameRef.current);
      navigate(to, { replace, ...options, viewTransition: true });
    };
  }, [navigate, paneTabId, retargetTab]);
}
