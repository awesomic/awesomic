import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { useTabsStore } from "../../stores/tabs-store";

/**
 * Names the tab showing this route after what it shows (a group's name, a DM peer, a task title)
 * instead of the id at the end of its path. A null title leaves the tab as it is.
 */
export function useRouteTabTitle(title: string | null | undefined): void {
  const { pathname, search } = useLocation();
  const retitleTab = useTabsStore((state) => state.retitleTab);
  // Exact path first: a group and the thread opened beside it share a pathname.
  const tabId = useTabsStore(
    (state) =>
      (state.tabs.find((tab) => tab.path === `${pathname}${search}`) ?? state.tabs.find((tab) => tab.path === pathname))
        ?.id ?? null,
  );
  useEffect(() => {
    const next = title?.trim();
    if (tabId && next) retitleTab(tabId, next);
  }, [tabId, title, retitleTab]);
}
