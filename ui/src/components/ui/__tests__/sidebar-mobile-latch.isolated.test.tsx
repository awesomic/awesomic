/**
 * The mobile sidebar is a `Sheet`, and leaving the phone layout swaps the
 * branch that renders it rather than closing it. Its `open` flag therefore has
 * to be cleared on the way out, or returning to the phone layout remounts the
 * sheet already open and full-bleed over whatever the user was reading.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SidebarProvider, useSidebar } from "../sidebar";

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

describe("the sidebar's mobile sheet is not a one-way latch", () => {
  test("leaving the phone layout closes the sheet", () => {
    installDom(true);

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

    act(() => sidebar?.setOpenMobile(true));
    expect(sidebar?.openMobile).toBe(true);

    act(() => setMatches(false));
    expect(sidebar?.isMobile).toBe(false);
    expect(sidebar?.openMobile).toBe(false);

    // And coming back is a fresh, closed sheet rather than an open one.
    act(() => setMatches(true));
    expect(sidebar?.isMobile).toBe(true);
    expect(sidebar?.openMobile).toBe(false);
  });
});
