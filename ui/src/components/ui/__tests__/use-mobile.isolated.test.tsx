/**
 * Pins the class of defect behind §103: the app answered "is this a phone?"
 * from `window.innerWidth` while subscribing to a media query. The two
 * disagree — `matchMedia` resolves against the layout viewport, `innerWidth`
 * against the visual viewport, and a standalone WebKit app can still report the
 * pre-rotation width after a rotation — so the shell picked the desktop layout
 * on a phone and never recovered.
 *
 * Every assertion here therefore drives the hook from the media query alone and
 * feeds it an `innerWidth` that says the opposite.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SidebarProvider, useSidebar } from "../sidebar";
import { isMobileViewport, MOBILE_VIEWPORT_QUERY, useIsMobile } from "../use-mobile";

const mountedRoots: Root[] = [];
let previousGlobals: Record<string, unknown>;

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

type Viewport = { width: number; height: number; innerWidth?: number };

/**
 * A real media-query evaluator for the subset the predicate uses, so the test
 * measures the query the source ships rather than a hand-written boolean.
 */
function evaluateQuery(query: string, viewport: Viewport): boolean {
  return query.split(",").some((clause) =>
    clause.split(" and ").every((feature) => {
      const match = feature.trim().match(/^\((max-width|max-height):\s*(\d+)px\)$/);
      if (!match) return false;
      const limit = Number(match[2]);
      return match[1] === "max-width" ? viewport.width <= limit : viewport.height <= limit;
    }),
  );
}

/** Lets a test move the viewport the way a rotation does, mid-mount. */
let currentViewport: Viewport = { width: 390, height: 844 };

function installDom(viewport: Viewport): void {
  currentViewport = viewport;
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: viewport.innerWidth ?? viewport.width,
  });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: viewport.height });
  window.matchMedia = ((query: string) => ({
    get matches() {
      return evaluateQuery(query, currentViewport);
    },
    media: query,
    onchange: null,
    // A rotation that delivers no media-query event is the case the store has
    // to survive, so this stub deliberately never calls its listener.
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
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

/** Mounts `useIsMobile` and returns what it reported on the very first render. */
function readHook(): boolean {
  let reported = false;
  function Probe() {
    reported = useIsMobile();
    return null;
  }
  mount(<Probe />);
  return reported;
}

/** Mounts the shell's own provider and returns the `isMobile` it hands down. */
function readSidebarProvider(): boolean {
  let reported = false;
  function Probe() {
    reported = useSidebar().isMobile;
    return null;
  }
  mount(
    <SidebarProvider>
      <Probe />
    </SidebarProvider>,
  );
  return reported;
}

beforeEach(() => {
  previousGlobals = Object.fromEntries(GLOBAL_KEYS.map((key) => [key, Reflect.get(globalThis, key)]));
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  for (const mounted of mountedRoots.splice(0)) act(() => mounted.unmount());
  for (const key of GLOBAL_KEYS) Reflect.set(globalThis, key, previousGlobals[key]);
});

describe("phone predicate reads the media query, not innerWidth", () => {
  test("a phone in landscape is a phone even though innerWidth says desktop", () => {
    installDom({ width: 844, height: 390 });
    expect(isMobileViewport()).toBe(true);
    expect(readHook()).toBe(true);
  });

  test("the shell provider agrees with the hook in landscape", () => {
    installDom({ width: 844, height: 390 });
    expect(readSidebarProvider()).toBe(true);
  });

  test("a stale innerWidth after rotation does not flip the answer", () => {
    // Portrait layout viewport, but WebKit still reporting the landscape width.
    installDom({ width: 390, height: 844, innerWidth: 844 });
    expect(isMobileViewport()).toBe(true);
    expect(readHook()).toBe(true);
    expect(readSidebarProvider()).toBe(true);
  });

  test("a desktop window that is small but not short stays desktop", () => {
    installDom({ width: 1000, height: 620 });
    expect(isMobileViewport()).toBe(false);
    expect(readHook()).toBe(false);
    expect(readSidebarProvider()).toBe(false);
  });

  test("a wide desktop window stays desktop even when it is short", () => {
    installDom({ width: 1440, height: 420 });
    expect(isMobileViewport()).toBe(false);
    expect(readHook()).toBe(false);
  });

  test("a narrow viewport is a phone", () => {
    installDom({ width: 390, height: 844 });
    expect(isMobileViewport()).toBe(true);
    expect(readHook()).toBe(true);
    expect(readSidebarProvider()).toBe(true);
  });

  test("a rotation that delivers no media-query event still corrects the layout", () => {
    // WebKit is not obliged to fire both `change` and `resize`, and the
    // symptom that started §103 was a rotated phone that never healed. The
    // media-query stub here never calls its listener, so only the window
    // event is left to wake the store.
    installDom({ width: 390, height: 844 });

    let reported = false;
    function Probe() {
      reported = useIsMobile();
      return null;
    }
    mount(<Probe />);
    expect(reported).toBe(true);

    currentViewport = { width: 1440, height: 900 };
    act(() => {
      window.dispatchEvent(new window.Event("resize"));
    });
    expect(reported).toBe(false);

    currentViewport = { width: 390, height: 844 };
    act(() => {
      window.dispatchEvent(new window.Event("orientationchange"));
    });
    expect(reported).toBe(true);
  });

  test("the query itself carries both the width and the height clause", () => {
    expect(MOBILE_VIEWPORT_QUERY).toContain("max-width: 767px");
    expect(MOBILE_VIEWPORT_QUERY).toContain("max-height");
  });
});
