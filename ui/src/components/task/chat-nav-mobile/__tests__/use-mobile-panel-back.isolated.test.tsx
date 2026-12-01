/**
 * `isFullscreen` lives in a store that outlives the component that set it, and
 * while it is set the page's only back gesture is disabled. So the hook that
 * turns it on when a phone opens Preview has to turn it off again when the
 * surface stops being a phone's Preview — otherwise a rotation leaves the user
 * with no way back until the next full reload.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useMobilePanelBack } from "../use-mobile-panel-back";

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
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

function installDom(): void {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  Object.assign(window, {
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(16);
      return 1;
    },
    cancelAnimationFrame: () => {},
  });
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    SVGElement: window.SVGElement,
    Event: window.Event,
    navigator: window.navigator,
  });
}

function mount(element: ReactElement): Root {
  const container = document.createElement("div");
  document.body.append(container);
  let created: Root | null = null;
  act(() => {
    created = createRoot(container);
    mountedRoots.push(created);
    created.render(element);
  });
  return created as unknown as Root;
}

beforeEach(() => {
  previousGlobals = Object.fromEntries(GLOBAL_KEYS.map((key) => [key, Reflect.get(globalThis, key)]));
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  installDom();
});

afterEach(() => {
  for (const mounted of mountedRoots.splice(0)) act(() => mounted.unmount());
  for (const key of GLOBAL_KEYS) Reflect.set(globalThis, key, previousGlobals[key]);
});

function renderPanelBack(calls: boolean[]) {
  function Probe({ isMobile, isPreview }: { isMobile: boolean; isPreview: boolean }) {
    useMobilePanelBack({
      isMobile,
      isSplitOpen: true,
      isPreview,
      navigationType: "PUSH",
      routeIsPreview: isPreview,
      canLeave: async () => true,
      hideSplit: () => {},
      setFullscreen: (open) => calls.push(open),
    });
    return null;
  }
  return Probe;
}

describe("fullscreen is released when the surface stops being a phone's Preview", () => {
  test("losing the phone layout closes the fullscreen this hook opened", () => {
    const calls: boolean[] = [];
    const Probe = renderPanelBack(calls);
    const root = mount(<Probe isMobile isPreview />);

    expect(calls).toEqual([true]);

    act(() => root.render(<Probe isMobile={false} isPreview />));
    expect(calls).toEqual([true, false]);
  });

  test("closing Preview closes fullscreen as well", () => {
    const calls: boolean[] = [];
    const Probe = renderPanelBack(calls);
    const root = mount(<Probe isMobile isPreview />);

    act(() => root.render(<Probe isMobile isPreview={false} />));
    expect(calls).toEqual([true, false]);
  });

  test("a surface that never opened fullscreen does not close anyone else's", () => {
    const calls: boolean[] = [];
    const Probe = renderPanelBack(calls);
    mount(<Probe isMobile={false} isPreview={false} />);

    expect(calls).toEqual([]);
  });
});
