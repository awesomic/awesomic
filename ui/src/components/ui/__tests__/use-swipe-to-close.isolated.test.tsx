import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useSwipeToClose } from "../use-swipe-to-close";

const SWIPE_EVENTS = [
  "touchstart",
  "touchmove",
  "touchend",
  "touchcancel",
  "pointerdown",
  "pointermove",
  "pointerup",
  "pointercancel",
] as const;
const PANEL = '[data-slot="panel"]';

let root: Root | null = null;
let previousGlobals: Record<string, unknown>;
const GLOBAL_KEYS = [
  "window",
  "document",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "navigator",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

beforeEach(() => {
  previousGlobals = Object.fromEntries(GLOBAL_KEYS.map((key) => [key, Reflect.get(globalThis, key)]));
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  Object.assign(globalThis, previousGlobals);
});

function installDom(width: number): HTMLElement {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    navigator: window.navigator,
  });
  const element = window.document.getElementById("root");
  if (!element) throw new Error("missing root");
  return element as unknown as HTMLElement;
}

function Probe({ enabled, onClose }: { enabled: boolean; onClose: () => void }) {
  useSwipeToClose({ enabled, selector: PANEL, onClose, direction: "left" });
  return (
    <div>
      <div data-slot="sheet-overlay" />
      <div data-slot="panel">nav</div>
    </div>
  );
}

async function mountProbe(enabled: boolean) {
  const rootElement = installDom(390); // 30% threshold ≈ 117px (offsetWidth is 0 → falls back to innerWidth)
  let closed = 0;
  root = createRoot(rootElement);
  await act(async () => {
    root?.render(<Probe enabled={enabled} onClose={() => closed++} />);
  });
  const panel = rootElement.querySelector<HTMLElement>(PANEL);
  if (!panel) throw new Error("missing panel");
  return { panel, closed: () => closed };
}

/**
 * A phone finger drives the hook through touch events; it ignores touch-typed
 * pointer events so iOS cannot end the drag with its own pointercancel.
 */
function touch(
  type: "touchstart" | "touchmove" | "touchend",
  clientX: number,
  clientY: number,
  timeStamp: number,
  target: Element,
) {
  const event = new (globalThis.Event as typeof Event)(type, { bubbles: true, cancelable: true });
  const point = { clientX, clientY };
  Object.defineProperties(event, {
    touches: { value: type === "touchend" ? [] : [point] },
    changedTouches: { value: [point] },
    timeStamp: { value: timeStamp },
  });
  target.dispatchEvent(event);
  return event;
}

/** A mouse or trackpad drag, as in the desktop app, goes through pointer events. */
function mouse(
  type: "pointerdown" | "pointermove" | "pointerup",
  clientX: number,
  clientY: number,
  timeStamp: number,
  target: Element,
) {
  const event = new (globalThis.Event as typeof Event)(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    clientX: { value: clientX },
    clientY: { value: clientY },
    pointerType: { value: "mouse" },
    button: { value: 0 },
    timeStamp: { value: timeStamp },
  });
  target.dispatchEvent(event);
  return event;
}

describe("useSwipeToClose", () => {
  test("tracks the finger and flings the panel closed past the distance threshold", async () => {
    const { panel, closed } = await mountProbe(true);

    touch("touchstart", 300, 100, 0, panel);
    const drag = touch("touchmove", 100, 100, 100, panel); // dx = -200, horizontal
    expect(drag.defaultPrevented).toBe(true); // the drag owns the gesture, so iOS does not scroll
    expect(panel.style.transform).toBe("translate3d(-200px,0,0)");

    touch("touchend", 100, 100, 120, panel);
    expect(panel.style.transform).toBe("translate3d(-100%,0,0)"); // committed to exit
    panel.dispatchEvent(new (globalThis.Event as typeof Event)("transitionend", { bubbles: true }));
    expect(closed()).toBe(1);
  });

  test("follows a mouse drag and flings the panel closed past the distance threshold", async () => {
    const { panel, closed } = await mountProbe(true);

    mouse("pointerdown", 300, 100, 0, panel);
    const drag = mouse("pointermove", 100, 100, 100, panel); // dx = -200, horizontal
    expect(drag.defaultPrevented).toBe(true);
    expect(panel.style.transform).toBe("translate3d(-200px,0,0)");

    mouse("pointerup", 100, 100, 120, panel);
    expect(panel.style.transform).toBe("translate3d(-100%,0,0)");
    panel.dispatchEvent(new (globalThis.Event as typeof Event)("transitionend", { bubbles: true }));
    expect(closed()).toBe(1);
  });

  test("springs back without closing when released short of the threshold at low speed", async () => {
    const { panel, closed } = await mountProbe(true);

    touch("touchstart", 300, 100, 0, panel);
    touch("touchmove", 270, 100, 100, panel); // dx = -30 over 100ms → velocity -0.3 (no flick)
    expect(panel.style.transform).toBe("translate3d(-30px,0,0)");

    touch("touchend", 270, 100, 120, panel);
    expect(panel.style.transform).toBe("translate3d(0,0,0)"); // returns home
    expect(closed()).toBe(0);
  });

  test("lets a vertical scroll gesture fall through untouched", async () => {
    const { panel, closed } = await mountProbe(true);

    touch("touchstart", 300, 100, 0, panel);
    const scroll = touch("touchmove", 302, 300, 100, panel); // dy dominates → not our gesture
    expect(scroll.defaultPrevented).toBe(false); // the native scroll keeps the gesture
    touch("touchend", 302, 300, 120, panel);

    expect(panel.style.transform).toBeFalsy(); // never engaged
    expect(closed()).toBe(0);
  });

  test("attaches capture listeners while enabled and removes every one on unmount", async () => {
    const rootElement = installDom(390);
    const doc = globalThis.document as Document;
    const added: string[] = [];
    const removed: string[] = [];
    const realAdd = doc.addEventListener.bind(doc);
    const realRemove = doc.removeEventListener.bind(doc);
    doc.addEventListener = ((type: string, ...rest: unknown[]) => {
      added.push(type);
      return (realAdd as (...a: unknown[]) => void)(type, ...rest);
    }) as typeof doc.addEventListener;
    doc.removeEventListener = ((type: string, ...rest: unknown[]) => {
      removed.push(type);
      return (realRemove as (...a: unknown[]) => void)(type, ...rest);
    }) as typeof doc.removeEventListener;

    root = createRoot(rootElement);
    await act(async () => {
      root?.render(<Probe enabled onClose={() => {}} />);
    });
    for (const type of SWIPE_EVENTS) expect(added).toContain(type);

    await act(async () => root?.unmount());
    root = null;
    for (const type of SWIPE_EVENTS) expect(removed).toContain(type);
  });

  test("attaches nothing and ignores drags while disabled", async () => {
    const { panel, closed } = await mountProbe(false);

    touch("touchstart", 300, 100, 0, panel);
    touch("touchmove", 100, 100, 100, panel);
    touch("touchend", 100, 100, 120, panel);

    expect(panel.style.transform).toBeFalsy();
    expect(closed()).toBe(0);
  });
});
