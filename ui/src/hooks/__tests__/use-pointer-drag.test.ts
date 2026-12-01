/**
 * Tests for `use-pointer-drag`: the pure click-vs-drag rule, plus the gesture
 * behaviours every consumer of the shared hook depends on — the click that ends
 * a drag is swallowed only where a surface opts in, Escape cancels without
 * dropping, a portalled child never starts a gesture, and a second pointer
 * never orphans the first.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { DRAG_THRESHOLD_PX, exceedsDragThreshold, usePointerDrag } from "../use-pointer-drag";

describe("use-pointer-drag constants", () => {
  it("DRAG_THRESHOLD_PX is a positive pixel count that matches platform conventions", () => {
    expect(DRAG_THRESHOLD_PX).toBeGreaterThan(0);
    expect(Number.isInteger(DRAG_THRESHOLD_PX)).toBe(true);
    // Keep in the 3-6 px range: too low = accidental drag on tiny tremors;
    // too high = laggy feel on intentional drag starts.
    expect(DRAG_THRESHOLD_PX).toBeGreaterThanOrEqual(3);
    expect(DRAG_THRESHOLD_PX).toBeLessThanOrEqual(6);
  });
});

describe("exceedsDragThreshold", () => {
  it("returns false for identical start/current (no movement)", () => {
    expect(exceedsDragThreshold({ x: 100, y: 100 }, { x: 100, y: 100 })).toBe(false);
  });

  it("returns false for movement strictly below threshold", () => {
    // 3px east, 0px north — below threshold of 4
    expect(exceedsDragThreshold({ x: 100, y: 100 }, { x: 103, y: 100 })).toBe(false);
    expect(exceedsDragThreshold({ x: 100, y: 100 }, { x: 100, y: 103 })).toBe(false);
  });

  it("returns true exactly at threshold (4px east)", () => {
    expect(exceedsDragThreshold({ x: 100, y: 100 }, { x: 104, y: 100 })).toBe(true);
  });

  it("returns true for diagonal movement exceeding threshold radius", () => {
    // sqrt(3^2 + 3^2) = ~4.24 > 4 threshold
    expect(exceedsDragThreshold({ x: 100, y: 100 }, { x: 103, y: 103 })).toBe(true);
  });

  it("returns false for diagonal movement inside threshold radius", () => {
    // sqrt(2^2 + 2^2) = ~2.83 < 4 threshold
    expect(exceedsDragThreshold({ x: 100, y: 100 }, { x: 102, y: 102 })).toBe(false);
  });

  it("treats negative deltas symmetrically (left/up movement)", () => {
    expect(exceedsDragThreshold({ x: 100, y: 100 }, { x: 96, y: 100 })).toBe(true);
    expect(exceedsDragThreshold({ x: 100, y: 100 }, { x: 100, y: 96 })).toBe(true);
    expect(exceedsDragThreshold({ x: 100, y: 100 }, { x: 97, y: 100 })).toBe(false);
  });

  it("handles large movements (drag well past threshold)", () => {
    expect(exceedsDragThreshold({ x: 100, y: 100 }, { x: 500, y: 500 })).toBe(true);
  });
});

const GLOBAL_KEYS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
] as const;
const savedGlobals = new Map<string, unknown>(
  GLOBAL_KEYS.map((key) => [key, (globalThis as Record<string, unknown>)[key]]),
);
const roots: { unmount: () => void }[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const [key, value] of savedGlobals) (globalThis as Record<string, unknown>)[key] = value;
});

interface GestureProbe {
  calls: string[];
  keydownListeners: () => number;
  handle: HTMLElement;
  fire: (...event: FiredEvent) => Promise<Event>;
  fireInOneTask: (events: FiredEvent[]) => Promise<Event[]>;
}

type FiredEvent = [type: string, init: Record<string, unknown>, target?: EventTarget];

async function mountGesture(options: { thresholdPx?: number } = {}): Promise<GestureProbe> {
  const parsed = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window: parsed.window,
    document: parsed.document,
    navigator: parsed.window.navigator,
    HTMLElement: parsed.window.HTMLElement,
    Element: parsed.window.Element,
    Node: parsed.window.Node,
    Event: parsed.window.Event,
    MouseEvent: parsed.window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  let keydown = 0;
  const addEventListener = parsed.window.addEventListener.bind(parsed.window);
  const removeEventListener = parsed.window.removeEventListener.bind(parsed.window);
  parsed.window.addEventListener = (type: string, ...rest: never[]) => {
    if (type === "keydown") keydown += 1;
    return addEventListener(type, ...rest);
  };
  parsed.window.removeEventListener = (type: string, ...rest: never[]) => {
    if (type === "keydown") keydown -= 1;
    return removeEventListener(type, ...rest);
  };

  const calls: string[] = [];
  function Probe() {
    const handlersFor = usePointerDrag({
      onStart: () => calls.push("start"),
      onOver: () => undefined,
      onDrop: (index) => calls.push(`drop:${index}`),
      onEnd: (released) => calls.push(released ? "end" : "end:cancelled"),
      ...options,
    });
    const handlers = handlersFor(0);
    return createElement("div", {
      "data-drop-zone-index": "1",
      ...handlers.handleProps,
      onClickCapture: handlers.suppressDragClick,
    });
  }

  const container = parsed.document.getElementById("root");
  if (!container) throw new Error("missing root");
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(createElement(Probe));
    await Promise.resolve();
  });
  const handle = container.firstElementChild as unknown as HTMLElement;
  // linkedom has no layout: every point is over the handle, which is drop zone 1.
  Object.assign(parsed.document, { elementFromPoint: () => handle });
  // Every event in one call is dispatched in the same task. A browser sends the
  // click a release produces in the pointerup's task, before any timer runs;
  // separate act() calls yield a macrotask, where the hook's 0 ms disarm fires.
  const fireInOneTask = async (events: FiredEvent[]) => {
    const fired = events.map(([type, init, target]) => {
      const event = new parsed.window.Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, init);
      return { event, target };
    });
    await act(async () => {
      for (const { event, target } of fired) (target ?? parsed.window).dispatchEvent(event);
      await Promise.resolve();
    });
    return fired.map(({ event }) => event as Event);
  };
  const fire = async (...event: FiredEvent) => (await fireInOneTask([event]))[0];
  return { calls, keydownListeners: () => keydown, handle, fire, fireInOneTask };
}

const press = { button: 0, pointerId: 1, pointerType: "mouse", buttons: 1, clientX: 0, clientY: 0 };
const move = { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: 60, clientY: 60 };

describe("usePointerDrag gestures", () => {
  it("swallows only the click that ends a drag", async () => {
    const probe = await mountGesture();
    await probe.fire("pointerdown", press, probe.handle);
    await probe.fire("pointermove", move);
    const [, afterDrag] = await probe.fireInOneTask([
      ["pointerup", { pointerId: 1, clientX: 60, clientY: 60 }],
      ["click", { button: 0 }, probe.handle],
    ]);
    expect(probe.calls).toEqual(["start", "drop:1", "end"]);
    expect(afterDrag.defaultPrevented).toBe(true);
    const plain = await probe.fire("click", { button: 0 }, probe.handle);
    expect(plain.defaultPrevented).toBe(false);
  });

  it("a press that never moves past the threshold stays a click", async () => {
    const probe = await mountGesture();
    await probe.fire("pointerdown", press, probe.handle);
    await probe.fire("pointermove", { ...move, clientX: 2, clientY: 1 });
    await probe.fire("pointerup", { pointerId: 1, clientX: 2, clientY: 1 });
    expect(probe.calls).toEqual(["end:cancelled"]);
    const click = await probe.fire("click", { button: 0 }, probe.handle);
    expect(click.defaultPrevented).toBe(false);
  });

  it("ignores a pointer that started in a portalled child", async () => {
    const probe = await mountGesture();
    const outside = probe.handle.ownerDocument.createElement("div");
    probe.handle.ownerDocument.body.appendChild(outside);
    await probe.fire("pointerdown", press, outside);
    await probe.fire("pointermove", move);
    await probe.fire("pointerup", { pointerId: 1, clientX: 60, clientY: 60 });
    expect(probe.calls).toEqual([]);
  });

  it("cancels a live drag on Escape instead of dropping", async () => {
    const probe = await mountGesture();
    await probe.fire("pointerdown", press, probe.handle);
    await probe.fire("pointermove", move);
    await probe.fire("keydown", { key: "Escape" });
    expect(probe.calls).toEqual(["start", "end:cancelled"]);
  });

  it("leaves a later click alone when a drag ended without one", async () => {
    // A pointercancel produces no click at all, and an Escape-cancelled drag
    // released over a gap clicks somewhere else. Neither may cost a handle its
    // next genuine click — this hook is shared with every other drag surface.
    const probe = await mountGesture();
    await probe.fire("pointerdown", press, probe.handle);
    await probe.fire("pointermove", move);
    await probe.fire("pointercancel", { pointerId: 1 });
    expect(probe.calls).toEqual(["start", "end:cancelled"]);
    const afterCancel = await probe.fire("click", { button: 0 }, probe.handle);
    expect(afterCancel.defaultPrevented).toBe(false);

    const escaped = await mountGesture();
    await escaped.fire("pointerdown", press, escaped.handle);
    await escaped.fire("pointermove", move);
    await escaped.fire("keydown", { key: "Escape" });
    await escaped.fire("click", { button: 0 }, escaped.handle.ownerDocument.body);
    const afterEscape = await escaped.fire("click", { button: 0 }, escaped.handle);
    expect(afterEscape.defaultPrevented).toBe(false);
  });

  it("listens for Escape only while a gesture is live", async () => {
    const probe = await mountGesture();
    expect(probe.keydownListeners()).toBe(0);
    await probe.fire("pointerdown", press, probe.handle);
    expect(probe.keydownListeners()).toBe(1);
    await probe.fire("pointerup", { pointerId: 1, clientX: 0, clientY: 0 });
    expect(probe.keydownListeners()).toBe(0);
  });

  it("ends a mouse gesture whose release never arrived instead of dragging on hover", async () => {
    const probe = await mountGesture();
    await probe.fire("pointerdown", press, probe.handle);
    await probe.fire("pointermove", { ...move, buttons: 0 });
    expect(probe.calls).toEqual(["end:cancelled"]);
  });

  it("a second pointer does not orphan the first gesture", async () => {
    const probe = await mountGesture();
    await probe.fire("pointerdown", press, probe.handle);
    await probe.fire("pointerdown", { ...press, pointerId: 2 }, probe.handle);
    await probe.fire("pointermove", move);
    await probe.fire("pointerup", { pointerId: 1, clientX: 60, clientY: 60 });
    expect(probe.calls).toEqual(["start", "drop:1", "end"]);
  });

  it("a caller's larger threshold keeps a shaky click a click", async () => {
    const probe = await mountGesture({ thresholdPx: 8 });
    await probe.fire("pointerdown", press, probe.handle);
    await probe.fire("pointermove", { ...move, clientX: 5, clientY: 4 });
    await probe.fire("pointerup", { pointerId: 1, clientX: 5, clientY: 4 });
    expect(probe.calls).toEqual(["end:cancelled"]);
    expect(exceedsDragThreshold({ x: 0, y: 0 }, { x: 5, y: 4 }, 8)).toBe(false);
    expect(exceedsDragThreshold({ x: 0, y: 0 }, { x: 8, y: 0 }, 8)).toBe(true);
  });

  it("a drag whose click never arrives does not swallow the next click", async () => {
    const probe = await mountGesture();
    await probe.fire("pointerdown", press, probe.handle);
    await probe.fire("pointermove", move);
    await probe.fire("pointerup", { pointerId: 1, clientX: 60, clientY: 60 });
    // The release landed outside the window: no click follows. The flag clears on the next tick.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const later = await probe.fire("click", { button: 0 }, probe.handle);
    expect(later.defaultPrevented).toBe(false);
  });

  it("switching away from the window ends the gesture without a drop", async () => {
    const probe = await mountGesture();
    await probe.fire("pointerdown", press, probe.handle);
    await probe.fire("pointermove", move);
    await probe.fire("blur", {});
    expect(probe.calls).toEqual(["start", "end:cancelled"]);
  });
});
