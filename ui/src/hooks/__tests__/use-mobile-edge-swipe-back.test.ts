/**
 * Logic-only tests for `use-mobile-edge-swipe-back`. The release decision is the
 * shared `resolveSwipeRelease` the drawers already use, so the net-new rules are
 * the arming strip — only a touch that lands in the surface's left edge may drag
 * the page back, and the strip is measured from the surface, not the screen —
 * and the guarded exit both ways out of a pushed surface share.
 */

import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { resolveSwipeRelease } from "@/components/ui/use-swipe-to-close";
import {
  EDGE_ARM_PX,
  isEdgeSwipeStart,
  isLeavingMobileSurface,
  isPoppingMobileSurface,
  leaveMobileSurface,
  popMobileSurface,
} from "../use-mobile-edge-swipe-back";

const SCREEN_WIDTH = 390;

describe("isEdgeSwipeStart", () => {
  test("arms inside the edge strip and stops at its far side", () => {
    expect(isEdgeSwipeStart(0, 0)).toBe(true);
    expect(isEdgeSwipeStart(EDGE_ARM_PX, 0)).toBe(true);
    expect(isEdgeSwipeStart(EDGE_ARM_PX + 1, 0)).toBe(false);
  });

  test("ignores touches past the strip, so chat content keeps its own gestures", () => {
    expect(isEdgeSwipeStart(SCREEN_WIDTH / 2, 0)).toBe(false);
  });

  test("measures from the surface, not the screen, when insets offset it", () => {
    expect(isEdgeSwipeStart(48, 44)).toBe(true);
    expect(isEdgeSwipeStart(20, 44)).toBe(false);
  });
});

describe("edge swipe release", () => {
  test("a short drag springs back and a past-threshold drag pops", () => {
    expect(resolveSwipeRelease(40, 0, SCREEN_WIDTH, "right")).toBe("spring");
    expect(resolveSwipeRelease(200, 0, SCREEN_WIDTH, "right")).toBe("dismiss");
  });

  test("a fast flick pops before the distance threshold", () => {
    expect(resolveSwipeRelease(60, 1.2, SCREEN_WIDTH, "right")).toBe("dismiss");
  });
});

describe("popMobileSurface re-entrancy", () => {
  test("a second back on a surface already sliding out is ignored", () => {
    const { document } = parseHTML("<html><body><section></section></body></html>");
    const node = document.querySelector("section") as unknown as HTMLElement;
    const originalWindow = globalThis.window;
    // linkedom has no transitions or matchMedia; the timeout is what finishes.
    (globalThis as { window?: unknown }).window = {
      matchMedia: () => ({ matches: false }),
      setTimeout: () => 0,
    };
    try {
      let handed = 0;
      popMobileSurface(node, () => handed++);
      popMobileSurface(node, () => handed++);
      expect(handed).toBe(0);
      expect(isPoppingMobileSurface(node)).toBe(true);
    } finally {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });
});

describe("popMobileSurface after the hand-back", () => {
  /**
   * Back on a phone slid the surface off to the right and navigated, and only an
   * unmount ever put it back. Chat to chat on one page instance, a split view
   * reconciling both branches onto one node, or a route chunk still loading all
   * keep the same node on screen — parked off-screen, so the user saw white.
   */
  function popWithQueuedFrames(onDone: (node: HTMLElement) => void): {
    node: HTMLElement;
    handed: () => number;
    drain: () => void;
  } {
    const { document } = parseHTML("<html><body><section></section></body></html>");
    const node = document.querySelector("section") as unknown as HTMLElement;
    const queue: Array<() => void> = [];
    const originalWindow = globalThis.window;
    (globalThis as { window?: unknown }).window = {
      matchMedia: () => ({ matches: false }),
      setTimeout: (callback: () => void) => {
        queue.push(callback);
        return 0;
      },
      requestAnimationFrame: (callback: () => void) => {
        queue.push(callback);
        return 0;
      },
    };
    let handed = 0;
    try {
      popMobileSurface(node, () => {
        handed += 1;
        onDone(node);
      });
    } catch (error) {
      (globalThis as { window?: unknown }).window = originalWindow;
      throw error;
    }
    return {
      node,
      handed: () => handed,
      drain: () => {
        try {
          for (let guard = 0; queue.length > 0 && guard < 50; guard += 1) queue.shift()?.();
        } finally {
          (globalThis as { window?: unknown }).window = originalWindow;
        }
      },
    };
  }

  test("a surface that survives the navigation is put back, without re-sliding", () => {
    const { node, handed, drain } = popWithQueuedFrames(() => {});
    expect(node.style.transform).toBe("translate3d(100%,0,0)");
    drain();
    expect(handed()).toBe(1);
    expect(node.style.transform).toBe("");
    expect(node.style.transition).toBe("");
    expect(isPoppingMobileSurface(node)).toBe(false);
  });

  test("the surface stays off-screen through the hand-back itself, so it never flashes back in", () => {
    let transformAtHandBack = "";
    const { drain } = popWithQueuedFrames((node) => {
      transformAtHandBack = node.style.transform;
    });
    drain();
    expect(transformAtHandBack).toBe("translate3d(100%,0,0)");
  });

  test("back stays closed on a surface already handed back until it is put back", () => {
    // The history entry already moved; a second back from the same render would
    // navigate twice.
    let handedBackLeaving = false;
    const { node, drain } = popWithQueuedFrames((surface) => {
      handedBackLeaving = isLeavingMobileSurface(surface);
    });
    drain();
    expect(handedBackLeaving).toBe(true);
    expect(isLeavingMobileSurface(node)).toBe(false);
  });

  test("a surface that unmounted on the way out is left alone", () => {
    const { node, drain } = popWithQueuedFrames((surface) => surface.remove());
    drain();
    expect(node.style.transform).toBe("translate3d(100%,0,0)");
  });
});

describe("leaveMobileSurface", () => {
  test("a permission check that never answers counts as a refusal, and back reopens after the cap", async () => {
    // A hung check used to keep the reservation forever, so every later back on
    // the surface was silently ignored and the app looked frozen. Past the
    // deadline it is a refusal; the exit stays reserved only until the cap, so a
    // slow save cannot be started twice and a dead one cannot close back for good.
    const { document } = parseHTML("<html><body><section></section></body></html>");
    const node = document.querySelector("section") as unknown as HTMLElement;
    const timers: Array<() => void> = [];
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    (globalThis as { setTimeout: unknown }).setTimeout = (callback: () => void) => {
      timers.push(callback);
      return 0;
    };
    (globalThis as { clearTimeout: unknown }).clearTimeout = () => {};
    const calls: string[] = [];
    try {
      const exit = leaveMobileSurface({
        node,
        canLeave: () => new Promise<boolean>(() => {}),
        animate: () => calls.push("animate"),
        hide: () => {
          calls.push("hide");
        },
        onRefused: () => calls.push("refused"),
      });
      expect(isLeavingMobileSurface(node)).toBe(true);
      expect(timers.length).toBe(1);
      timers[0]?.();
      await exit;
      expect(calls).toEqual(["refused"]);
      expect(isLeavingMobileSurface(node)).toBe(true);
      expect(timers.length).toBe(2);
      timers[1]?.();
      for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
    expect(isLeavingMobileSurface(node)).toBe(false);
  });

  test("a slow check that lands after the deadline releases back when it lands", async () => {
    const { document } = parseHTML("<html><body><section></section></body></html>");
    const node = document.querySelector("section") as unknown as HTMLElement;
    const timers: Array<() => void> = [];
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    (globalThis as { setTimeout: unknown }).setTimeout = (callback: () => void) => {
      timers.push(callback);
      return 0;
    };
    (globalThis as { clearTimeout: unknown }).clearTimeout = () => {};
    let land: (value: boolean) => void = () => {};
    const calls: string[] = [];
    try {
      const exit = leaveMobileSurface({
        node,
        canLeave: () => new Promise<boolean>((resolve) => (land = resolve)),
        animate: () => calls.push("animate"),
        hide: () => {
          calls.push("hide");
        },
        onRefused: () => calls.push("refused"),
      });
      timers[0]?.();
      await exit;
      expect(isLeavingMobileSurface(node)).toBe(true);
      land(true);
      for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
    expect(calls).toEqual(["refused"]);
    expect(isLeavingMobileSurface(node)).toBe(false);
  });

  test("a permission check that throws counts as a refusal and frees the surface", async () => {
    const { document } = parseHTML("<html><body><section></section></body></html>");
    const node = document.querySelector("section") as unknown as HTMLElement;
    const calls: string[] = [];
    await leaveMobileSurface({
      node,
      canLeave: async () => {
        throw new Error("flush failed");
      },
      animate: () => calls.push("animate"),
      hide: () => {
        calls.push("hide");
      },
      onRefused: () => calls.push("refused"),
    });
    expect(calls).toEqual(["refused"]);
    expect(isLeavingMobileSurface(node)).toBe(false);
  });

  test("animates and closes when leaving is allowed", async () => {
    const calls: string[] = [];
    await leaveMobileSurface({
      canLeave: async () => true,
      animate: (done) => {
        calls.push("animate");
        done();
      },
      hide: () => calls.push("hide"),
    });
    expect(calls).toEqual(["animate", "hide"]);
  });

  test("leaves the surface where it is when the flush refuses", async () => {
    const calls: string[] = [];
    await leaveMobileSurface({
      canLeave: async () => false,
      animate: () => calls.push("animate"),
      hide: () => calls.push("hide"),
      onRefused: () => calls.push("refused"),
    });
    expect(calls).toEqual(["refused"]);
  });

  test("asks exactly once per exit, so a Video Studio flush cannot run twice", async () => {
    let asks = 0;
    let hides = 0;
    await leaveMobileSurface({
      canLeave: async () => {
        asks += 1;
        return true;
      },
      animate: (done) => done(),
      hide: () => {
        hides += 1;
      },
    });
    expect([asks, hides]).toEqual([1, 1]);
  });

  test("a second back during a pending flush is dropped, so the flush runs once", async () => {
    const { document } = parseHTML("<html><body><section></section></body></html>");
    const node = document.querySelector("section") as unknown as HTMLElement;
    let asks = 0;
    let hides = 0;
    let release: ((allowed: boolean) => void) | null = null;
    const canLeave = () =>
      new Promise<boolean>((resolve) => {
        asks += 1;
        release = resolve;
      });
    const exit = () =>
      leaveMobileSurface({
        node,
        canLeave,
        animate: (done) => done(),
        hide: () => {
          hides += 1;
        },
      });

    const first = exit();
    const second = exit();
    // The exit is reserved before the question is asked, so the second back never
    // reaches the owner — two concurrent Video Studio saves for one back.
    expect(asks).toBe(1);
    expect(isLeavingMobileSurface(node)).toBe(true);
    release?.(true);
    await Promise.all([first, second]);
    expect([asks, hides]).toEqual([1, 1]);
  });

  test("a refused exit releases the reservation, so a later back can retry", async () => {
    const { document } = parseHTML("<html><body><section></section></body></html>");
    const node = document.querySelector("section") as unknown as HTMLElement;
    let asks = 0;
    let allowed = false;
    const attempt = () =>
      leaveMobileSurface({
        node,
        canLeave: async () => {
          asks += 1;
          return allowed;
        },
        animate: (done) => done(),
        hide: () => {},
      });

    await attempt();
    expect(isLeavingMobileSurface(node)).toBe(false);
    allowed = true;
    await attempt();
    expect(asks).toBe(2);
  });

  test("a completed exit releases the reservation, so the same node can leave again", async () => {
    // A split view reconciles its two branches onto the same DOM node, so the
    // node that just left is the node that comes back. A reservation kept past
    // the exit made every later back on it a silent no-op.
    const { document } = parseHTML("<html><body><section></section></body></html>");
    const node = document.querySelector("section") as unknown as HTMLElement;
    let hides = 0;
    const attempt = () =>
      leaveMobileSurface({
        node,
        canLeave: async () => true,
        animate: (done) => done(),
        hide: () => {
          hides += 1;
        },
      });

    await attempt();
    expect(isLeavingMobileSurface(node)).toBe(false);
    await attempt();
    expect(hides).toBe(2);
  });

  test("an unguarded surface leaves straight away", async () => {
    const calls: string[] = [];
    await leaveMobileSurface({
      animate: (done) => {
        calls.push("animate");
        done();
      },
      hide: () => calls.push("hide"),
    });
    expect(calls).toEqual(["animate", "hide"]);
  });
});
