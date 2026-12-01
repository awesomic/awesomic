/**
 * The edge-swipe gesture on a real (linkedom) DOM with a mounted React root.
 * Spawned by `use-mobile-edge-swipe-back.test.ts` so the renderer state it
 * leaves behind cannot reach the rest of the suite.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { useMobileEdgeSwipeBack } from "../use-mobile-edge-swipe-back";

const SCREEN_WIDTH = 390;

describe("the gesture asks before it moves the surface", () => {
  let teardown: (() => Promise<void>) | null = null;

  afterEach(async () => {
    await teardown?.();
    teardown = null;
  });

  async function swipeBack({
    allowed,
    kind = "pointer",
    cancelled = false,
  }: {
    allowed: boolean;
    kind?: "pointer" | "touch";
    cancelled?: boolean;
  }): Promise<{
    node: HTMLElement;
    handed: number;
    asks: number;
  }> {
    let asks = 0;
    const canLeave = async () => {
      asks += 1;
      return allowed;
    };
    const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>');
    // Every global this fixture installs is restored in afterEach: bun runs the
    // suite in one process, and a linkedom document left behind breaks the
    // `instanceof` checks of every DOM test that happens to run after it.
    const installed = { document, window, HTMLElement: window.HTMLElement, Event: window.Event } as const;
    const saved = Object.fromEntries(
      [...Object.keys(installed), "IS_REACT_ACT_ENVIRONMENT"].map((key) => [
        key,
        (globalThis as Record<string, unknown>)[key],
      ]),
    );
    Object.assign(globalThis, installed, { IS_REACT_ACT_ENVIRONMENT: true });
    // linkedom has neither transitions nor media queries: run the pop's fallback
    // timeout straight away so the hand-back is observable in the same tick.
    Object.assign(window, {
      matchMedia: () => ({ matches: false }),
      innerWidth: SCREEN_WIDTH,
      setTimeout: (callback: () => void) => {
        callback();
        return 0;
      },
    });
    let handed = 0;

    function Host() {
      const ref = useRef<HTMLElement | null>(null);
      useMobileEdgeSwipeBack({
        enabled: true,
        targetRef: ref,
        canLeave,
        onBack: () => {
          handed += 1;
        },
      });
      return createElement("section", { ref, "data-surface": "true" });
    }

    const container = document.getElementById("root") as unknown as HTMLElement;
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(Host));
    });
    const node = container.querySelector("section") as unknown as HTMLElement;
    // Unmount before the globals go back: a root left mounted keeps React's
    // renderer mid-work, and every later suite that renders inherits that.
    teardown = async () => {
      await act(async () => root.unmount());
      Object.assign(globalThis, saved);
    };

    const pointer = (type: string, x: number): Event => {
      const event = new window.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        pointerType: { value: "mouse" },
        button: { value: 0 },
        clientX: { value: x },
        clientY: { value: 400 },
      });
      return event as unknown as Event;
    };

    const touch = (type: string, x: number): Event => {
      const event = new window.Event(type, { bubbles: true, cancelable: true });
      const points = [{ clientX: x, clientY: 400 }];
      Object.defineProperties(event, {
        touches: { value: type === "touchend" || type === "touchcancel" ? [] : points },
        changedTouches: { value: points },
      });
      return event as unknown as Event;
    };

    const drive = kind === "touch" ? touch : pointer;
    const names =
      kind === "touch"
        ? { down: "touchstart", move: "touchmove", up: cancelled ? "touchcancel" : "touchend" }
        : { down: "pointerdown", move: "pointermove", up: cancelled ? "pointercancel" : "pointerup" };

    await act(async () => {
      node.dispatchEvent(drive(names.down, 2));
      node.dispatchEvent(drive(names.move, 120));
      node.dispatchEvent(drive(names.move, 320));
      node.dispatchEvent(drive(names.up, 320));
    });
    // The guard is a promise raced against its deadline, so the decision lands
    // a few microtasks after release.
    await act(async () => {
      for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
    });
    return { node, handed, asks };
  }

  test("a refused flush springs the panel back instead of handing over", async () => {
    const { node, handed, asks } = await swipeBack({ allowed: false });
    expect(handed).toBe(0);
    expect(asks).toBe(1);
    expect(node.style.transform).toBe("translate3d(0,0,0)");
  });

  test("an approved flush slides the panel out, asks once and hands over once", async () => {
    const { node, handed, asks } = await swipeBack({ allowed: true });
    expect(handed).toBe(1);
    expect(asks).toBe(1);
    // The host never unmounts here, like a chat that hands back to another
    // chat on the same page instance: the surface must not stay parked
    // off-screen, or the user is left looking at a white page.
    expect(node.style.transform).toBe("");
  });

  test("a touch the OS cancels past the threshold springs back instead of popping", async () => {
    const { node, handed, asks } = await swipeBack({ allowed: true, kind: "touch", cancelled: true });
    // A cancel is not a release: the drag had crossed the dismiss threshold,
    // and treating it as one would navigate away from a gesture the user
    // never finished — a call, a notification, or a scroll taking over.
    expect(handed).toBe(0);
    expect(asks).toBe(0);
    expect(node.style.transform).toBe("translate3d(0,0,0)");
  });

  test("a pointer the browser cancels past the threshold springs back too", async () => {
    const { node, handed, asks } = await swipeBack({ allowed: true, cancelled: true });
    expect(handed).toBe(0);
    expect(asks).toBe(0);
    expect(node.style.transform).toBe("translate3d(0,0,0)");
  });

  test("a finished touch still pops, so the cancel path did not disarm the gesture", async () => {
    const { handed, asks } = await swipeBack({ allowed: true, kind: "touch" });
    expect([handed, asks]).toEqual([1, 1]);
  });
});
