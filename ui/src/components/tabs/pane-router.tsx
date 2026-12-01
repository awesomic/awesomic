import { createContext, type ReactNode, useContext, useMemo, useRef } from "react";
import {
  createPath,
  type Location,
  type NavigationType,
  type Navigator,
  parsePath,
  type RouteObject,
  type To,
  UNSAFE_LocationContext,
  UNSAFE_NavigationContext,
  UNSAFE_RouteContext,
  useRoutes,
} from "react-router-dom";
import { tabTargetForRoute } from "../../hooks/use-tab-route-sync";
import { type TabDescriptor, useTabsStore } from "../../stores/tabs-store";

export interface PaneInfo {
  paneId: string;
  tabId: string;
  /**
   * Whether the tab is on screen. A tab kept alive behind another one stays
   * mounted with its state but is not visible; its `paneId` is then empty.
   */
  visible: boolean;
}

const PaneContext = createContext<PaneInfo | null>(null);
/**
 * Whether the pane owns the window's address. A context of its own, so moving
 * focus between panes re-renders only the components that ask — not every
 * reader of the pane's id, which is most of a page.
 */
const PaneFocusContext = createContext(true);

/** The pane a component renders in, or null outside the tab workspace. */
export function usePane(): PaneInfo | null {
  return useContext(PaneContext);
}

/**
 * Whether this component may own window-wide, single-instance state (the
 * active chat, the document title, global shortcuts). Several panes can show
 * pages at once; only the focused one speaks for the window. Outside a pane the
 * component is the window's only page, so it does.
 */
export function useIsFocusedPane(): boolean {
  return useContext(PaneFocusContext);
}

/** A pane's routes resolve from the app's root, not under the shell's own match. */
const ROOT_ROUTE_CONTEXT = { outlet: null, matches: [], isDataRoute: false } as const;

function toPath(to: To): string {
  return typeof to === "string" ? to : createPath(to);
}

/** The location a pane shows, kept stable while its address stays the same so pages do not re-run effects. */
export function paneLocation(
  tabPath: string,
  windowLocation: Location | null,
  previous: Location | null,
  pendingState: unknown,
  /** True on the render where the pane takes the window's address after rendering without it. */
  gainingFocus = false,
): Location {
  // The focused pane is the window's address: reuse the router's own location so
  // its key, hash and navigation state reach the page exactly as the router has
  // them. While the window has moved on its own (a sidebar link, Back, a deep
  // link) the tab catches up a moment later; the pane already shows the window.
  if (windowLocation) {
    // Gaining focus is not a navigation: the window's address has caught up with
    // the tab's, so the page keeps the location it already renders instead of
    // re-rendering everything that reads it for an identical address.
    if (
      previous &&
      previous !== windowLocation &&
      gainingFocus &&
      previous.pathname === windowLocation.pathname &&
      previous.search === windowLocation.search &&
      previous.hash === windowLocation.hash &&
      windowLocation.state == null
    )
      return previous;
    return windowLocation;
  }
  if (previous && `${previous.pathname}${previous.search}` === tabPath) return previous;
  const parsed = parsePath(tabPath);
  return {
    pathname: parsed.pathname || "/",
    search: parsed.search ?? "",
    hash: parsed.hash ?? "",
    state: pendingState ?? null,
    key: Math.random().toString(36).slice(2, 10),
  } as unknown as Location;
}

/** Matches against the pane's own location context, provided just above it. */
function PaneRoutesOutlet({ routes }: { routes: RouteObject[] }) {
  return useRoutes(routes);
}

/**
 * Renders one tab's page inside a pane, with a router of its own: the page
 * reads the tab's address from `useLocation`, and its navigations move the tab,
 * not the window. The focused pane also drives the window's history, so the URL
 * bar, Back and reload follow the pane the user is working in.
 */
export function PaneRoutes({
  routes,
  tab,
  paneId,
  visible = true,
  focused,
  windowLocation,
  windowNavigationType,
}: {
  routes: RouteObject[];
  tab: TabDescriptor;
  /** The pane showing the tab; empty while the tab is kept alive off screen. */
  paneId: string;
  /** False for a tab kept alive off screen: it is never focused and never owns the window's address. */
  visible?: boolean;
  focused: boolean;
  /**
   * The window's location, for the focused pane while no tab activation is on
   * its way to the router; null otherwise. Passed in rather than read here, so
   * a window navigation re-renders the focused pane's page and no other.
   */
  windowLocation: Location | null;
  /** How the window reached `windowLocation`; pages read it through `useNavigationType`. */
  windowNavigationType: NavigationType;
}): ReactNode {
  const outer = useContext(UNSAFE_NavigationContext);
  const navigateTab = useTabsStore((state) => state.navigateTab);
  const paneFocused = visible && focused;
  const focusedRef = useRef(paneFocused);
  focusedRef.current = paneFocused;
  const tabIdRef = useRef(tab.id);
  tabIdRef.current = tab.id;
  const previousRef = useRef<Location | null>(null);
  const hadWindowLocationRef = useRef(false);
  /** The window location a focus gain answered with the pane's own; rendering it again is still no navigation. */
  const adoptedWindowLocationRef = useRef<Location | null>(null);
  const pendingStateRef = useRef<unknown>(null);
  const pendingTypeRef = useRef<NavigationType | null>(null);
  const navigationTypeRef = useRef<NavigationType>("POP" as NavigationType);

  const navigator = useMemo<Navigator>(() => {
    const commit = (to: To, state: unknown, replace: boolean, options?: Parameters<Navigator["push"]>[2]) => {
      if (focusedRef.current) {
        // The window's history is the source of truth for the focused pane; the
        // route sync carries the new address back into the tab.
        (replace ? outer.navigator.replace : outer.navigator.push)(to, state, options);
        return;
      }
      const path = toPath(to);
      const [pathname = path, search] = path.split("#")[0]?.split("?") ?? [path];
      pendingStateRef.current = state ?? null;
      pendingTypeRef.current = (replace ? "REPLACE" : "PUSH") as NavigationType;
      navigateTab(tabIdRef.current, tabTargetForRoute(pathname, search ? `?${search}` : ""));
    };
    return {
      createHref: (to) => outer.navigator.createHref(to),
      ...(outer.navigator.encodeLocation ? { encodeLocation: outer.navigator.encodeLocation } : {}),
      // History belongs to the window, so only the focused pane can walk it. A
      // pane is focused by the press that reaches its page, so a Back control
      // inside it is already the focused one by the time it runs.
      go: (delta) => {
        if (focusedRef.current) outer.navigator.go(delta);
      },
      push: (to, state, options) => commit(to, state, false, options),
      replace: (to, state, options) => commit(to, state, true, options),
    };
  }, [outer.navigator, navigateTab]);

  const navigationContext = useMemo(() => ({ ...outer, navigator }), [outer, navigator]);
  const ownWindowLocation = visible ? windowLocation : null;
  const location = paneLocation(
    tab.path,
    ownWindowLocation,
    previousRef.current,
    pendingStateRef.current,
    ownWindowLocation !== null &&
      (!hadWindowLocationRef.current || ownWindowLocation === adoptedWindowLocationRef.current),
  );
  // A new location carries how it was reached — the window's own type for the
  // focused pane, the pane's push or replace for its own navigation, a pop for
  // anything else — and its navigation state belongs to it alone.
  if (location !== previousRef.current) {
    navigationTypeRef.current = ownWindowLocation
      ? windowNavigationType
      : (pendingTypeRef.current ?? ("POP" as NavigationType));
    pendingStateRef.current = null;
    pendingTypeRef.current = null;
  }
  // Only the focus-gaining render reuses the pane's location; while the pane
  // keeps the window's address, every window navigation reaches its page.
  hadWindowLocationRef.current = ownWindowLocation !== null;
  adoptedWindowLocationRef.current =
    ownWindowLocation !== null && location !== ownWindowLocation ? ownWindowLocation : null;
  previousRef.current = location;
  const navigationType = navigationTypeRef.current;
  // The pane's own location context shadows the window's: a window navigation
  // stops here instead of re-rendering every page in every pane.
  const locationContext = useMemo(() => ({ location, navigationType }), [location, navigationType]);
  const info = useMemo<PaneInfo>(
    () => ({ paneId: visible ? paneId : "", tabId: tab.id, visible }),
    [paneId, tab.id, visible],
  );
  // The same element every render, so this component re-rendering (a focus
  // change, the window's navigation type) does not re-render the page below;
  // the page re-renders only for the contexts it reads.
  const outlet = useMemo(() => <PaneRoutesOutlet routes={routes} />, [routes]);

  return (
    <UNSAFE_NavigationContext.Provider value={navigationContext}>
      <UNSAFE_RouteContext.Provider value={ROOT_ROUTE_CONTEXT as never}>
        <UNSAFE_LocationContext.Provider value={locationContext as never}>
          <PaneContext.Provider value={info}>
            <PaneFocusContext.Provider value={paneFocused}>{outlet}</PaneFocusContext.Provider>
          </PaneContext.Provider>
        </UNSAFE_LocationContext.Provider>
      </UNSAFE_RouteContext.Provider>
    </UNSAFE_NavigationContext.Provider>
  );
}
