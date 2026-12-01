/**
 * A row in the phone sheet that opens a page must close the sheet, or the page opens underneath it and
 * "All chats" or a tapped chat look like they did nothing. Docked desktop sidebars stay as they are.
 */

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement, Suspense } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NavigationRenderedSignal } from "../../tabs/NavigationRenderedSignal";
import { SidebarProvider, useCloseSidebarForNavigation, useSidebar } from "../sidebar";

const mountedRoots: Root[] = [];
let previousGlobals: Record<string, unknown>;
let setMatches: (matches: boolean) => void = () => {};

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

/** A media query the test can flip, the way a rotation flips the real one. */
function installDom(initialMatches: boolean): void {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  let matches = initialMatches;
  const listeners = new Set<() => void>();
  setMatches = (next: boolean) => {
    matches = next;
    for (const listener of [...listeners]) listener();
  };
  window.matchMedia = ((query: string) => ({
    get matches() {
      return matches;
    },
    media: query,
    onchange: null,
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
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
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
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

beforeEach(() => {
  previousGlobals = Object.fromEntries(GLOBAL_KEYS.map((key) => [key, Reflect.get(globalThis, key)]));
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  for (const mounted of mountedRoots.splice(0)) act(() => mounted.unmount());
  for (const key of GLOBAL_KEYS) Reflect.set(globalThis, key, previousGlobals[key]);
});

describe("useCloseSidebarForNavigation", () => {
  function setup(phone: boolean) {
    installDom(phone);
    let sidebar: ReturnType<typeof useSidebar> | null = null;
    let close: () => void = () => {};
    function Probe() {
      sidebar = useSidebar();
      close = useCloseSidebarForNavigation();
      return null;
    }
    mount(
      <SidebarProvider>
        <Probe />
      </SidebarProvider>,
    );
    return { sidebar: () => sidebar, close: () => close() };
  }

  test("on a phone the sheet stays up until the page has rendered, then closes as a navigation", () => {
    const probe = setup(true);
    act(() => probe.sidebar()?.setOpenMobile(true));
    expect(probe.sidebar()?.openMobile).toBe(true);
    act(() => probe.close());
    // The tap alone must not uncover the page being left while the next one loads.
    expect(probe.sidebar()?.openMobile).toBe(true);
    act(() => probe.sidebar()?.settleNavigationClose());
    expect(probe.sidebar()?.openMobile).toBe(false);
    expect(probe.sidebar()?.takeClosedForNavigation()).toBe(true);
  });

  test("a navigation that never renders a page closes the sheet after the fallback", () => {
    jest.useFakeTimers();
    try {
      const probe = setup(true);
      act(() => probe.sidebar()?.setOpenMobile(true));
      act(() => probe.close());
      expect(probe.sidebar()?.openMobile).toBe(true);
      act(() => {
        jest.advanceTimersByTime(4100);
      });
      expect(probe.sidebar()?.openMobile).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test("dismissing and reopening the sheet by hand forgets a waiting close", () => {
    jest.useFakeTimers();
    try {
      const probe = setup(true);
      act(() => probe.sidebar()?.setOpenMobile(true));
      act(() => probe.close());
      act(() => probe.sidebar()?.setOpenMobile(false));
      act(() => probe.sidebar()?.setOpenMobile(true));
      act(() => probe.sidebar()?.settleNavigationClose());
      act(() => {
        jest.advanceTimersByTime(4100);
      });
      expect(probe.sidebar()?.openMobile).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a destination still loading does not close the sheet; its render does", async () => {
    installDom(true);
    let sidebar: ReturnType<typeof useSidebar> | null = null;
    let close: () => void = () => {};
    let release: () => void = () => {};
    let loaded = false;
    const loading = new Promise<void>((resolve) => {
      release = () => {
        loaded = true;
        resolve();
      };
    });
    function Probe() {
      sidebar = useSidebar();
      close = useCloseSidebarForNavigation();
      return null;
    }
    function LazyDestination() {
      if (!loaded) throw loading;
      return null;
    }
    mount(
      <SidebarProvider>
        <Probe />
        <Suspense fallback={null}>
          <LazyDestination />
          <NavigationRenderedSignal locationKey="after" />
        </Suspense>
      </SidebarProvider>,
    );
    act(() => sidebar?.setOpenMobile(true));
    act(() => close());
    // The destination chunk has not resolved: the boundary has committed nothing, so the signal has not run.
    expect(sidebar?.openMobile).toBe(true);
    await act(async () => {
      release();
      await loading;
    });
    expect(sidebar?.openMobile).toBe(false);
  });

  test("a rendered page closes nothing when no row asked for it", () => {
    const probe = setup(true);
    act(() => probe.sidebar()?.setOpenMobile(true));
    act(() => probe.sidebar()?.settleNavigationClose());
    expect(probe.sidebar()?.openMobile).toBe(true);
  });

  test("on desktop it leaves the docked sidebar alone", () => {
    const probe = setup(false);
    const before = probe.sidebar()?.open;
    act(() => probe.close());
    act(() => probe.sidebar()?.settleNavigationClose());
    expect(probe.sidebar()?.open).toBe(before);
    expect(probe.sidebar()?.takeClosedForNavigation()).toBe(false);
  });

  test("outside a provider it does nothing", () => {
    installDom(true);
    let close: () => void = () => {};
    function Probe() {
      close = useCloseSidebarForNavigation();
      return null;
    }
    mount(<Probe />);
    expect(() => close()).not.toThrow();
  });
});
