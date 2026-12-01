import { type ReactNode, useCallback } from "react";
import { useSearchParams } from "react-router-dom";
import { MobilePageHeaderRow } from "@/components/shell/nav-mobile/MobilePageHeaderRow";

export type MobileRecentsTab = "chats" | "activity";

/** The search param that keeps Activity open across opening a chat and coming back. */
const TAB_PARAM = "show";
const ACTIVITY_VALUE = "activity";

/**
 * Which phone Recents tab is open. Chats unless the URL says Activity, and
 * always Chats when there is no activity to show. Switching replaces the
 * history entry, so the back gesture never steps through tab flips.
 */
export function useMobileRecentsTab(activityAvailable: boolean): [MobileRecentsTab, (tab: MobileRecentsTab) => void] {
  const [params, setParams] = useSearchParams();
  const tab: MobileRecentsTab = activityAvailable && params.get(TAB_PARAM) === ACTIVITY_VALUE ? "activity" : "chats";
  const setTab = useCallback(
    (next: MobileRecentsTab) =>
      setParams(
        (current) => {
          const updated = new URLSearchParams(current);
          if (next === "activity") updated.set(TAB_PARAM, ACTIVITY_VALUE);
          else updated.delete(TAB_PARAM);
          return updated;
        },
        { replace: true },
      ),
    [setParams],
  );
  return [tab, setTab];
}

/**
 * The phone's top on Recents: one row — the round menu button, the search
 * field (or the page name), then the "⋯" actions menu. Recents is the chats
 * list, so there is no Chats | Activity switch; Activity lives in the menu.
 */
export function MobileRecentsHeader({ search, actions }: { search?: ReactNode; actions: ReactNode }) {
  return (
    <MobilePageHeaderRow>
      <div className="min-w-0 flex-1">
        {search ?? <h1 className="font-heading text-lg font-semibold text-foreground">Recents</h1>}
      </div>
      {actions}
    </MobilePageHeaderRow>
  );
}
