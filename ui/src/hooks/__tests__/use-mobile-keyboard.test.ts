/**
 * Logic-only tests for `use-mobile-keyboard`. The React lifecycle is thin glue
 * over `resolveMobileKeyboardState`, so the two viewport regimes the hook has
 * to survive — a standalone PWA (layout viewport shrinks too, overlap ~0) and a
 * Safari tab (only `visualViewport` shrinks) — are pinned on the pure resolver.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  isTrustworthyViewportReading,
  resolveMobileKeyboardState,
  shouldResetDocumentScroll,
  useMobileKeyboard,
  useMobileKeyboardTransform,
} from "../use-mobile-keyboard";

const SCREEN = 874;
const KEYBOARD = 336;

let mountedRoot: Root | null = null;
const originalGlobals = {
  document: globalThis.document,
  window: globalThis.window,
  HTMLElement: globalThis.HTMLElement,
  Event: globalThis.Event,
  IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT,
};

function restoreGlobal(key: keyof typeof originalGlobals): void {
  const value = originalGlobals[key];
  if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
  else (globalThis as Record<string, unknown>)[key] = value;
}

function installMobileKeyboardDom() {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const viewport = new window.EventTarget() as EventTarget & { height: number; offsetTop: number };
  viewport.height = SCREEN;
  viewport.offsetTop = 0;
  let viewportResizeListenerAdds = 0;
  let viewportResizeListenerRemoves = 0;
  const addViewportListener = viewport.addEventListener.bind(viewport);
  const removeViewportListener = viewport.removeEventListener.bind(viewport);
  viewport.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean) => {
    if (type === "resize") viewportResizeListenerAdds += 1;
    addViewportListener(type, listener, options);
  }) as typeof viewport.addEventListener;
  viewport.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean) => {
    if (type === "resize") viewportResizeListenerRemoves += 1;
    removeViewportListener(type, listener, options);
  }) as typeof viewport.removeEventListener;
  Object.defineProperty(window, "innerHeight", { configurable: true, value: SCREEN, writable: true });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });

  let nextFrameId = 1;
  const frames = new Map<number, FrameRequestCallback>();
  Object.assign(window, {
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  });
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const flushFrames = () => {
    const pending = [...frames.values()];
    frames.clear();
    act(() => {
      pending.forEach((callback) => {
        callback(16);
      });
    });
  };

  return {
    document,
    window,
    viewport,
    frames,
    flushFrames,
    viewportListenerCounts: () => ({ adds: viewportResizeListenerAdds, removes: viewportResizeListenerRemoves }),
  };
}

function TransformProbe({
  enabled,
  hideWhenOpen = false,
  id = "transform-target",
}: {
  enabled: boolean;
  hideWhenOpen?: boolean;
  id?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useMobileKeyboardTransform(enabled, ref, hideWhenOpen);
  return createElement("div", { id, ref });
}

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  restoreGlobal("document");
  restoreGlobal("window");
  restoreGlobal("HTMLElement");
  restoreGlobal("Event");
  restoreGlobal("IS_REACT_ACT_ENVIRONMENT");
});

describe("resolveMobileKeyboardState", () => {
  test("standalone PWA: layout viewport shrinks with the keyboard, overlap stays 0", () => {
    const state = resolveMobileKeyboardState({
      editableFocused: true,
      baselineHeight: SCREEN,
      viewportHeight: SCREEN - KEYBOARD,
      innerHeight: SCREEN - KEYBOARD,
      offsetTop: 0,
    });

    expect(state.keyboardOpen).toBe(true);
    expect(state.overlap).toBe(0);
  });

  test("Safari tab: only the visual viewport shrinks, overlap drives the lift", () => {
    const state = resolveMobileKeyboardState({
      editableFocused: true,
      baselineHeight: SCREEN,
      viewportHeight: SCREEN - KEYBOARD,
      innerHeight: SCREEN,
      offsetTop: 0,
    });

    expect(state.keyboardOpen).toBe(true);
    expect(state.overlap).toBe(KEYBOARD);
  });

  test("focus without a viewport shrink (hardware keyboard) stays closed", () => {
    const state = resolveMobileKeyboardState({
      editableFocused: true,
      baselineHeight: SCREEN,
      viewportHeight: SCREEN,
      innerHeight: SCREEN,
      offsetTop: 0,
    });

    expect(state.keyboardOpen).toBe(false);
    expect(state.overlap).toBe(0);
  });

  test("a shrunken viewport without focus is not the keyboard", () => {
    const state = resolveMobileKeyboardState({
      editableFocused: false,
      baselineHeight: SCREEN,
      viewportHeight: SCREEN - KEYBOARD,
      innerHeight: SCREEN - KEYBOARD,
      offsetTop: 0,
    });

    expect(state.keyboardOpen).toBe(false);
  });

  test("small viewport nudges (Safari toolbar collapse) stay closed but still report the overlap", () => {
    const state = resolveMobileKeyboardState({
      editableFocused: true,
      baselineHeight: SCREEN,
      viewportHeight: SCREEN - 48,
      innerHeight: SCREEN,
      offsetTop: 0,
    });

    // Deliberate, and the reason the two values are separate: `overlap` is how
    // much of the layout viewport something is covering — Safari's bottom bar
    // here — and a bottom-anchored composer must clear it or it sits behind the
    // toolbar. `keyboardOpen` only decides whether to drop the tab-bar reserve.
    // Gating the lift on `keyboardOpen` would put the composer back under the
    // toolbar, which is the bug this pair exists to prevent.
    expect(state.keyboardOpen).toBe(false);
    expect(state.overlap).toBe(48);
  });

  test("browser chrome covering the viewport with nothing focused still reports the overlap", () => {
    // Scrolling in a Safari tab collapses and expands the bottom toolbar with
    // no keyboard and no focused field. A bottom-anchored composer still has to
    // clear it, so the obstruction is reported while the keyboard stays closed.
    const state = resolveMobileKeyboardState({
      editableFocused: false,
      baselineHeight: SCREEN,
      viewportHeight: SCREEN - 48,
      innerHeight: SCREEN,
      offsetTop: 0,
    });

    expect(state.keyboardOpen).toBe(false);
    expect(state.overlap).toBe(48);
  });

  test("the shrink threshold is exact at its boundary", () => {
    const at = (shrink: number) =>
      resolveMobileKeyboardState({
        editableFocused: true,
        baselineHeight: SCREEN,
        viewportHeight: SCREEN - shrink,
        innerHeight: SCREEN - shrink,
        offsetTop: 0,
      }).keyboardOpen;

    expect(at(79)).toBe(false);
    expect(at(80)).toBe(true);
  });

  test("a scrolled visual viewport does not inflate the overlap", () => {
    const state = resolveMobileKeyboardState({
      editableFocused: true,
      baselineHeight: SCREEN,
      viewportHeight: SCREEN - KEYBOARD,
      innerHeight: SCREEN,
      offsetTop: 120,
    });

    expect(state.overlap).toBe(KEYBOARD - 120);
  });
});

describe("useMobileKeyboard", () => {
  test("coalesces viewport events into one frame and skips identical measurements", () => {
    const { document, window, viewport, frames, flushFrames } = installMobileKeyboardDom();

    let latest = { keyboardOpen: false, overlap: 0 };
    let renders = 0;
    function HookProbe() {
      latest = useMobileKeyboard(true);
      renders += 1;
      return null;
    }

    const container = document.getElementById("root");
    if (!container) throw new Error("missing test root");
    mountedRoot = createRoot(container);
    act(() => mountedRoot?.render(createElement(HookProbe)));
    expect(frames.size).toBe(1);
    flushFrames();
    expect(renders).toBe(1);

    viewport.height = SCREEN - 48;
    viewport.dispatchEvent(new window.Event("resize"));
    viewport.dispatchEvent(new window.Event("scroll"));
    viewport.dispatchEvent(new window.Event("resize"));
    expect(frames.size).toBe(1);
    flushFrames();
    expect(latest).toEqual({ keyboardOpen: false, overlap: 48 });
    expect(renders).toBe(2);

    viewport.dispatchEvent(new window.Event("resize"));
    viewport.dispatchEvent(new window.Event("scroll"));
    expect(frames.size).toBe(1);
    flushFrames();
    expect(renders).toBe(2);

    viewport.height -= 0.5;
    viewport.dispatchEvent(new window.Event("resize"));
    flushFrames();
    expect(renders).toBe(2);
  });
});

describe("useMobileKeyboardTransform", () => {
  test("shares one observer across consumers until the final consumer unmounts", () => {
    const { document, window, viewport, frames, flushFrames, viewportListenerCounts } = installMobileKeyboardDom();
    const container = document.getElementById("root");
    if (!container) throw new Error("missing test root");
    mountedRoot = createRoot(container);

    const renderConsumers = (showFirst: boolean, showSecond: boolean) =>
      createElement(
        "section",
        null,
        showFirst ? createElement(TransformProbe, { enabled: true, id: "first-transform-target" }) : null,
        showSecond ? createElement(TransformProbe, { enabled: true, id: "second-transform-target" }) : null,
      );

    act(() => mountedRoot?.render(renderConsumers(true, true)));
    expect(viewportListenerCounts()).toEqual({ adds: 1, removes: 0 });
    expect(frames.size).toBe(1);
    flushFrames();

    const first = document.getElementById("first-transform-target");
    const second = document.getElementById("second-transform-target");
    if (!first || !second) throw new Error("missing transform targets");
    viewport.height = SCREEN - 48;
    viewport.dispatchEvent(new window.Event("resize"));
    expect(frames.size).toBe(1);
    flushFrames();
    expect(first.style.transform).toBe("translateY(-48px)");
    expect(second.style.transform).toBe("translateY(-48px)");

    act(() => mountedRoot?.render(renderConsumers(false, true)));
    expect(first.style.transform).toBe("");
    expect(viewportListenerCounts()).toEqual({ adds: 1, removes: 0 });
    viewport.height = SCREEN - 64;
    viewport.dispatchEvent(new window.Event("resize"));
    expect(frames.size).toBe(1);
    flushFrames();
    expect(second.style.transform).toBe("translateY(-64px)");

    act(() => mountedRoot?.render(renderConsumers(false, false)));
    expect(second.style.transform).toBe("");
    expect(viewportListenerCounts()).toEqual({ adds: 1, removes: 1 });
    viewport.height = SCREEN - 72;
    viewport.dispatchEvent(new window.Event("resize"));
    expect(frames.size).toBe(0);
  });

  test("writes overlap to the element and clears it when overlap returns to zero", () => {
    const { document, window, viewport, flushFrames } = installMobileKeyboardDom();
    const container = document.getElementById("root");
    if (!container) throw new Error("missing test root");
    mountedRoot = createRoot(container);
    act(() => mountedRoot?.render(createElement(TransformProbe, { enabled: true })));
    flushFrames();

    const target = document.getElementById("transform-target");
    if (!target) throw new Error("missing transform target");
    viewport.height = SCREEN - 48;
    viewport.dispatchEvent(new window.Event("resize"));
    flushFrames();
    expect(target.style.transform).toBe("translateY(-48px)");

    viewport.height = SCREEN;
    viewport.dispatchEvent(new window.Event("resize"));
    flushFrames();
    expect(target.style.transform).toBe("");
  });

  test("hides the element while the keyboard is open", () => {
    const { document, window, viewport, flushFrames } = installMobileKeyboardDom();
    const input = document.createElement("input");
    document.body.append(input);
    const container = document.getElementById("root");
    if (!container) throw new Error("missing test root");
    mountedRoot = createRoot(container);
    act(() => mountedRoot?.render(createElement(TransformProbe, { enabled: true, hideWhenOpen: true })));
    flushFrames();

    input.dispatchEvent(new window.Event("focusin", { bubbles: true }));
    viewport.height = SCREEN - KEYBOARD;
    viewport.dispatchEvent(new window.Event("resize"));
    flushFrames();

    const target = document.getElementById("transform-target");
    if (!target) throw new Error("missing transform target");
    expect(target.style.transform).toBe("translateY(150%)");
  });

  test("lifts above a keyboard that opens without any viewport event (iOS 26 Safari)", () => {
    const { document, window, viewport, flushFrames } = installMobileKeyboardDom();
    const input = document.createElement("input");
    document.body.append(input);
    const container = document.getElementById("root");
    if (!container) throw new Error("missing test root");
    mountedRoot = createRoot(container);
    act(() => mountedRoot?.render(createElement(TransformProbe, { enabled: true })));
    flushFrames();

    input.dispatchEvent(new window.Event("focusin", { bubbles: true }));
    flushFrames();
    // The keyboard slides in; Safari reports the smaller viewport but sends no resize.
    viewport.height = SCREEN - KEYBOARD;
    flushFrames();

    const target = document.getElementById("transform-target");
    if (!target) throw new Error("missing transform target");
    expect(target.style.transform).toBe(`translateY(-${KEYBOARD}px)`);
  });

  test("drops the lift when that keyboard closes without any viewport event", async () => {
    const { document, window, viewport, flushFrames } = installMobileKeyboardDom();
    const input = document.createElement("input");
    document.body.append(input);
    const container = document.getElementById("root");
    if (!container) throw new Error("missing test root");
    mountedRoot = createRoot(container);
    act(() => mountedRoot?.render(createElement(TransformProbe, { enabled: true })));
    input.dispatchEvent(new window.Event("focusin", { bubbles: true }));
    viewport.height = SCREEN - KEYBOARD;
    flushFrames();

    input.dispatchEvent(new window.Event("focusout", { bubbles: true }));
    // The blur is confirmed on the next macrotask, after focus had a chance to move on.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    viewport.height = SCREEN;
    flushFrames();

    expect(document.getElementById("transform-target")?.style.transform).toBe("");
  });

  test("a tap on the already-focused field follows the keyboard back in", () => {
    const { document, window, viewport, flushFrames } = installMobileKeyboardDom();
    const now = spyOn(Date, "now").mockReturnValue(0);
    try {
      const input = document.createElement("input");
      document.body.append(input);
      const container = document.getElementById("root");
      if (!container) throw new Error("missing test root");
      mountedRoot = createRoot(container);
      act(() => mountedRoot?.render(createElement(TransformProbe, { enabled: true })));
      input.dispatchEvent(new window.Event("focusin", { bubbles: true }));
      flushFrames();
      // The follow window ends with the keyboard still down; the field keeps focus.
      now.mockReturnValue(2_000);
      flushFrames();
      flushFrames();

      input.dispatchEvent(new window.Event("pointerup", { bubbles: true }));
      viewport.height = SCREEN - KEYBOARD;
      flushFrames();

      expect(document.getElementById("transform-target")?.style.transform).toBe(`translateY(-${KEYBOARD}px)`);
    } finally {
      now.mockRestore();
    }
  });

  test("stops reading every frame once the keyboard has had time to settle, and on unmount", () => {
    const { document, window, frames, flushFrames } = installMobileKeyboardDom();
    const now = spyOn(Date, "now").mockReturnValue(0);
    try {
      const input = document.createElement("input");
      document.body.append(input);
      const container = document.getElementById("root");
      if (!container) throw new Error("missing test root");
      mountedRoot = createRoot(container);
      act(() => mountedRoot?.render(createElement(TransformProbe, { enabled: true })));
      input.dispatchEvent(new window.Event("focusin", { bubbles: true }));
      flushFrames();
      expect(frames.size).toBe(1);

      now.mockReturnValue(1_001);
      flushFrames();
      expect(frames.size).toBe(0);

      now.mockReturnValue(5_000);
      input.dispatchEvent(new window.Event("focusin", { bubbles: true }));
      expect(frames.size).toBeGreaterThan(0);
      act(() => mountedRoot?.unmount());
      mountedRoot = null;
      expect(frames.size).toBe(0);
    } finally {
      now.mockRestore();
    }
  });

  test("clears the transform when disabled and unmounted", () => {
    const { document, window, viewport, flushFrames } = installMobileKeyboardDom();
    const container = document.getElementById("root");
    if (!container) throw new Error("missing test root");
    mountedRoot = createRoot(container);
    act(() => mountedRoot?.render(createElement(TransformProbe, { enabled: true })));
    flushFrames();

    const target = document.getElementById("transform-target");
    if (!target) throw new Error("missing transform target");
    viewport.height = SCREEN - 48;
    viewport.dispatchEvent(new window.Event("resize"));
    flushFrames();
    expect(target.style.transform).toBe("translateY(-48px)");

    act(() => mountedRoot?.render(createElement(TransformProbe, { enabled: false })));
    expect(target.style.transform).toBe("");

    act(() => mountedRoot?.render(createElement(TransformProbe, { enabled: true })));
    flushFrames();
    expect(target.style.transform).toBe("translateY(-48px)");

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    expect(target.style.transform).toBe("");
  });
});

describe("resolveMobileKeyboardState rejects readings it cannot trust", () => {
  test("a rotation that leaves innerHeight stale is not a keyboard", () => {
    // Portrait innerHeight against a landscape visual viewport: the difference
    // is 454px, which used to sail past the 80px keyboard threshold and pin an
    // inline translateY(-454px) on the composer that nothing later cleared.
    const state = resolveMobileKeyboardState({
      editableFocused: true,
      baselineHeight: SCREEN,
      viewportHeight: 390,
      innerHeight: SCREEN,
      offsetTop: 0,
      scale: 1,
      layoutHeight: 390,
    });

    expect(state.keyboardOpen).toBe(false);
    expect(state.overlap).toBe(0);
  });

  test("a pinch-zoomed viewport is not a keyboard", () => {
    const state = resolveMobileKeyboardState({
      editableFocused: true,
      baselineHeight: SCREEN,
      viewportHeight: SCREEN - KEYBOARD,
      innerHeight: SCREEN,
      offsetTop: 0,
      scale: 2.4,
      layoutHeight: SCREEN,
    });

    expect(state.keyboardOpen).toBe(false);
    expect(state.overlap).toBe(0);
  });

  test("a scrollbar-sized disagreement is still trusted", () => {
    const state = resolveMobileKeyboardState({
      editableFocused: true,
      baselineHeight: SCREEN,
      viewportHeight: SCREEN - KEYBOARD,
      innerHeight: SCREEN,
      offsetTop: 0,
      scale: 1,
      layoutHeight: SCREEN - 15,
    });

    expect(state.overlap).toBe(KEYBOARD);
  });

  test("isTrustworthyViewportReading pins each rejection on its own", () => {
    const trusted = { scale: 1, innerHeight: SCREEN, layoutHeight: SCREEN };

    expect(isTrustworthyViewportReading(trusted)).toBe(true);
    expect(isTrustworthyViewportReading({ ...trusted, scale: 1.5 })).toBe(false);
    expect(isTrustworthyViewportReading({ ...trusted, scale: Number.NaN })).toBe(false);
    expect(isTrustworthyViewportReading({ ...trusted, layoutHeight: 390 })).toBe(false);
    // A DOM that never reports a layout height (jsdom, linkedom) is not
    // evidence of staleness, so it stays trusted.
    expect(isTrustworthyViewportReading({ ...trusted, layoutHeight: 0 })).toBe(true);
  });
});

describe("useMobileKeyboard survives a dropped animation frame", () => {
  // Real timers on purpose: stubbing `window.setTimeout` here also takes away
  // React's own macrotask scheduler and the renderer never flushes again.
  test("a swallowed frame does not deafen the observer forever", async () => {
    const { document, window, viewport, frames } = installMobileKeyboardDom();

    let latest = { keyboardOpen: false, overlap: 0 };
    function HookProbe() {
      latest = useMobileKeyboard(true);
      return null;
    }

    const container = document.getElementById("root");
    if (!container) throw new Error("missing test root");
    mountedRoot = createRoot(container);
    act(() => mountedRoot?.render(createElement(HookProbe)));

    // iOS parks rAF for the length of the rotation animation, so the frame the
    // subscription just asked for is never delivered.
    frames.clear();

    viewport.height = SCREEN - 48;
    viewport.dispatchEvent(new window.Event("resize"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
    });

    expect(latest.overlap).toBe(48);

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }, 10_000);
});

describe("shouldResetDocumentScroll", () => {
  test("puts back the page iOS scrolled to reveal the focused prompt", () => {
    // The app shell never scrolls the document, so this offset is iOS lifting the
    // whole page under the status bar and leaving a blank band below it.
    expect(shouldResetDocumentScroll({ scrollY: KEYBOARD, scale: 1, documentScrolls: false })).toBe(true);
  });

  test("leaves an unshifted page alone", () => {
    expect(shouldResetDocumentScroll({ scrollY: 0, scale: 1, documentScrolls: false })).toBe(false);
  });

  test("leaves a pinch-zoomed page to the user's panning", () => {
    expect(shouldResetDocumentScroll({ scrollY: 120, scale: 1.6, documentScrolls: false })).toBe(false);
  });

  test("leaves a page whose document is meant to scroll alone", () => {
    expect(shouldResetDocumentScroll({ scrollY: 400, scale: 1, documentScrolls: true })).toBe(false);
  });

  test("ignores an unreadable offset", () => {
    expect(shouldResetDocumentScroll({ scrollY: Number.NaN, scale: 1, documentScrolls: false })).toBe(false);
  });
});
