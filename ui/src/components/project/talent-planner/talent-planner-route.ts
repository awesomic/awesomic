import { useCallback, useEffect, useRef } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useIsFocusedPane } from "@/components/tabs/pane-router";

/** The address mark of the Planner page: `?planner=1` on the page the composer was sent from. */
export const TALENT_PLANNER_PARAM = "planner";

export type TalentPlannerRouteAction = "open" | "cancel" | "strip" | null;

/**
 * What the address does next to the Planner (#5162). Send opens the page as its own history entry;
 * Back leaving that entry ends the Planner with the request still in the composer; an address marked
 * with no Planner behind it (a reload, a pasted link: the answers live in memory only) goes back to
 * the composer. A Planner that ended on its own (sent, or handed back to today's flow) leaves the
 * address to the navigation that follows it.
 */
export function talentPlannerRouteAction({
  plannerOn,
  addressOn,
  opened,
  openElsewhere,
}: {
  plannerOn: boolean;
  addressOn: boolean;
  /** This composer pushed the Planner's entry and it was not left yet. */
  opened: boolean;
  /** Another composer mounted now has its Planner open: the mark may be that one's. */
  openElsewhere: boolean;
}): TalentPlannerRouteAction {
  if (plannerOn && !addressOn) return opened ? "cancel" : "open";
  if (!plannerOn && addressOn && !opened && !openElsewhere) return "strip";
  return null;
}

/** The composers whose Planner is open right now, so one composer never strips another's mark. */
const openPlanners = new Set<object>();

/**
 * Keeps the Planner page in the address and the history: the page opens on Send and Back closes it.
 * Returns `leave`, the page's own Back: it walks the history back, so the browser's Back and the
 * page's Back end in the same place.
 */
export function useTalentPlannerRoute(plannerOn: boolean, cancel: () => void): () => void {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const addressOn = searchParams.get(TALENT_PLANNER_PARAM) !== null;
  const openedRef = useRef(false);
  // The Planner's entry is on the window's history only when it opened in the pane that owns the
  // window's address (`pane-router.tsx`); elsewhere the mark lives in the tab's path alone.
  const onWindowRef = useRef(false);
  const focusedPane = useIsFocusedPane();
  const focusedPaneRef = useRef(focusedPane);
  focusedPaneRef.current = focusedPane;
  const ownerRef = useRef({});
  useEffect(() => {
    const owner = ownerRef.current;
    if (plannerOn) openPlanners.add(owner);
    else openPlanners.delete(owner);
    return () => {
      openPlanners.delete(owner);
    };
  }, [plannerOn]);
  useEffect(() => {
    const openElsewhere = [...openPlanners].some((owner) => owner !== ownerRef.current);
    const action = talentPlannerRouteAction({ plannerOn, addressOn, opened: openedRef.current, openElsewhere });
    if (action === "open") {
      openedRef.current = true;
      onWindowRef.current = focusedPaneRef.current;
      setSearchParams((params) => {
        params.set(TALENT_PLANNER_PARAM, "1");
        return params;
      });
    } else if (action === "cancel") {
      openedRef.current = false;
      cancel();
    } else if (action === "strip") {
      setSearchParams(
        (params) => {
          params.delete(TALENT_PLANNER_PARAM);
          return params;
        },
        { replace: true },
      );
    }
    // The Planner ended while its entry is still on screen: the entry is spent.
    if (!plannerOn && !addressOn) openedRef.current = false;
  }, [plannerOn, addressOn, cancel, setSearchParams]);
  // The page's Back walks the window's history only for an entry this composer pushed there, from
  // the pane that owns the window's address, once per entry; otherwise it closes the Planner in
  // place and drops its own mark.
  const { key: locationKey } = useLocation();
  const leftFromRef = useRef<string | null>(null);
  return useCallback(() => {
    if (leftFromRef.current === locationKey) return;
    if (openedRef.current && onWindowRef.current && addressOn && focusedPane) {
      leftFromRef.current = locationKey;
      navigate(-1);
      return;
    }
    const ownsMark = openedRef.current;
    openedRef.current = false;
    cancel();
    const openElsewhere = [...openPlanners].some((owner) => owner !== ownerRef.current);
    if (addressOn && (ownsMark || !openElsewhere)) {
      setSearchParams(
        (params) => {
          params.delete(TALENT_PLANNER_PARAM);
          return params;
        },
        { replace: true },
      );
    }
  }, [addressOn, cancel, focusedPane, locationKey, navigate, setSearchParams]);
}
