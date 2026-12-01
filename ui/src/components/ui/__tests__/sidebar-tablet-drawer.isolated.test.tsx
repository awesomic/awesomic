/**
 * An upright iPad slides the sidebar over the content as a drawer. The drawer's
 * open flag is transient: toggling it must never rewrite the docked
 * open/collapsed choice saved for wider screens, and turning the iPad sideways
 * must close it and hand back the docked sidebar exactly as it was saved.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SidebarProvider, useSidebar } from "../sidebar";
import { MOBILE_VIEWPORT_QUERY, TABLET_COMPACT_VIEWPORT_QUERY } from "../use-mobile";

const mountedRoots: Root[] = [];
let previousGlobals: Record<string, unknown>;
let setScreen: (screen: Screen) => void = () => {};
let storage: Map<string, string>;

type Screen = "phone" | "tablet-upright" | "wide";

const GLOBAL_KEYS = [
  "window",
  "document",
  "HTMLElement",
  "Element",
  "Node",
  "SVGElement",
  "Event",
  "navigator",
  "getComputedStyle",
  "localStorage",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

/** Media queries the test answers per screen, the way a rotation flips the real ones. */
function installDom(initial: Screen): void {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  let screen = initial;
  const listeners = new Set<() => void>();
  setScreen = (next: Screen) => {
    screen = next;
    for (const listener of [...listeners]) listener();
  };
  window.matchMedia = ((query: string) => ({
    get matches() {
      if (query === MOBILE_VIEWPORT_QUERY) return screen === "phone";
      if (query === TABLET_COMPACT_VIEWPORT_QUERY) return screen === "tablet-upright";
      throw new Error(`unexpected media query ${query}`);
    },
    media: query,
    onchange: null,
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  storage = new Map();
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    SVGElement: window.SVGElement,
    Event: window.Event,
    navigator: window.navigator,
    getComputedStyle: (() => ({ animationName: "none" })) as unknown as typeof getComputedStyle,
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
      clear: () => storage.clear(),
      key: () => null,
      get length() {
        return storage.size;
      },
    } as Storage,
  });
}

function mount(element: ReactElement): void {
  const container = document.createElement("div");
  document.body.append(container);
  act(() => {
    const root = createRoot(container);
    mountedRoots.push(root);
    root.render(element);
  });
}

function mountProbe(): { current: () => ReturnType<typeof useSidebar> } {
  let sidebar: ReturnType<typeof useSidebar> | null = null;
  function Probe() {
    sidebar = useSidebar();
    return null;
  }
  mount(
    <SidebarProvider>
      <Probe />
    </SidebarProvider>,
  );
  return {
    current: () => {
      if (!sidebar) throw new Error("sidebar context not mounted");
      return sidebar;
    },
  };
}

beforeEach(() => {
  previousGlobals = Object.fromEntries(GLOBAL_KEYS.map((key) => [key, Reflect.get(globalThis, key)]));
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  for (const mounted of mountedRoots.splice(0)) act(() => mounted.unmount());
  for (const key of GLOBAL_KEYS) Reflect.set(globalThis, key, previousGlobals[key]);
});

describe("the tablet sidebar drawer", () => {
  test("an upright iPad is a drawer, not a phone sheet and not a docked rail", () => {
    installDom("tablet-upright");
    const sidebar = mountProbe();
    expect(sidebar.current().isTabletDrawer).toBe(true);
    expect(sidebar.current().isMobile).toBe(false);
    expect(sidebar.current().openMobile).toBe(false);
  });

  test("the toggle opens and closes the drawer without touching the saved docked state", () => {
    installDom("tablet-upright");
    storage.set("somic.sidebar.open", "false");
    const sidebar = mountProbe();
    expect(sidebar.current().state).toBe("collapsed");

    act(() => sidebar.current().toggleSidebar());
    expect(sidebar.current().openMobile).toBe(true);
    expect(sidebar.current().state).toBe("collapsed");

    act(() => sidebar.current().toggleSidebar());
    expect(sidebar.current().openMobile).toBe(false);
    expect(storage.get("somic.sidebar.open")).toBe("false");
  });

  test("turning the iPad sideways closes the drawer and docks the sidebar as saved", () => {
    installDom("tablet-upright");
    storage.set("somic.sidebar.open", "true");
    const sidebar = mountProbe();
    act(() => sidebar.current().toggleSidebar());
    expect(sidebar.current().openMobile).toBe(true);

    act(() => setScreen("wide"));
    expect(sidebar.current().isTabletDrawer).toBe(false);
    expect(sidebar.current().openMobile).toBe(false);
    expect(sidebar.current().state).toBe("expanded");

    // Back upright, the drawer waits closed instead of covering the page.
    act(() => setScreen("tablet-upright"));
    expect(sidebar.current().isTabletDrawer).toBe(true);
    expect(sidebar.current().openMobile).toBe(false);
  });

  test("the docked toggle still saves the docked choice", () => {
    installDom("wide");
    const sidebar = mountProbe();
    act(() => sidebar.current().toggleSidebar());
    expect(sidebar.current().state).toBe("collapsed");
    expect(sidebar.current().openMobile).toBe(false);
    expect(storage.get("somic.sidebar.open")).toBe("false");
  });

  test("a navigation close is remembered once, a plain dismissal is not", () => {
    installDom("tablet-upright");
    const sidebar = mountProbe();
    act(() => sidebar.current().toggleSidebar());
    act(() => sidebar.current().closeMobileForNavigation());
    expect(sidebar.current().openMobile).toBe(false);
    expect(sidebar.current().takeClosedForNavigation()).toBe(true);
    expect(sidebar.current().takeClosedForNavigation()).toBe(false);

    // A navigation mark left behind never reaches the next open's dismissal.
    act(() => sidebar.current().closeMobileForNavigation());
    act(() => sidebar.current().toggleSidebar());
    act(() => sidebar.current().setOpenMobile(false));
    expect(sidebar.current().takeClosedForNavigation()).toBe(false);
  });

  test("an open drawer does not carry over into the phone sheet", () => {
    installDom("tablet-upright");
    const sidebar = mountProbe();
    act(() => sidebar.current().toggleSidebar());
    act(() => setScreen("phone"));
    expect(sidebar.current().isMobile).toBe(true);
    expect(sidebar.current().isTabletDrawer).toBe(false);
    expect(sidebar.current().openMobile).toBe(false);
  });
});
