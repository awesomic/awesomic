/**
 * The collapse rule both mobile composers share. The interesting half is not the
 * expand — it is everything that must NOT collapse the pill: focus moving to one
 * of its own buttons, a picker drawer taking focus away, and the ~260ms it takes
 * that drawer to animate out after it closes.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  DRAWER_CLOSE_GRACE_MS,
  type MobileComposerCollapse,
  useMobileComposerCollapse,
} from "../use-mobile-composer-collapse";

interface Harness {
  collapse: () => MobileComposerCollapse;
  focusEditor: () => Promise<void>;
  focusButton: () => Promise<void>;
  focusLink: () => Promise<void>;
  blur: () => Promise<void>;
  scheduleBlur: () => Promise<void>;
  setDrawerOpen: (open: boolean) => Promise<void>;
  pointerDown: (target: "surface" | "editor" | "button") => Promise<boolean>;
  focusEditorCalls: () => number;
  moveFocusOutside: () => void;
  advance: (ms: number) => void;
  canceledFrameHandles: () => number[];
  cleanup: () => Promise<void>;
}

async function mount(): Promise<Harness> {
  const { document, window } = parseHTML(
    '<html><body><div id="root"></div><div id="surface"><textarea id="editor"></textarea><button id="picker" type="button"></button><a id="link" href="/settings/billing"></a></div><div id="away"></div></body></html>',
  );
  const realNow = globalThis.performance.now.bind(globalThis.performance);

  let now = 1_000;
  // Only the clock is faked: React's renderer needs the real performance object
  // for its own marks, so the object stays and its `now` is swapped in place.
  Object.defineProperty(globalThis.performance, "now", { value: () => now, configurable: true });
  const frames: Array<() => void> = [];
  const canceledFrameHandles: number[] = [];
  Object.assign(window, {
    requestAnimationFrame: (callback: () => void) => {
      frames.push(callback);
      return frames.length;
    },
    cancelAnimationFrame: (handle: number) => {
      canceledFrameHandles.push(handle);
      frames[handle - 1] = () => {};
    },
  });
  // Restored wholesale in cleanup: bun shares one process across the suite, so a
  // linkedom document left in place breaks every DOM test that follows.
  const installed = { document, window, HTMLElement: window.HTMLElement } as const;
  const saved = Object.fromEntries(
    [...Object.keys(installed), "IS_REACT_ACT_ENVIRONMENT"].map((key) => [
      key,
      (globalThis as Record<string, unknown>)[key],
    ]),
  );
  Object.assign(globalThis, installed, { IS_REACT_ACT_ENVIRONMENT: true });

  const surface = document.getElementById("surface") as unknown as HTMLElement;
  const editor = document.getElementById("editor") as unknown as HTMLElement;
  const picker = document.getElementById("picker") as unknown as HTMLElement;
  const link = document.getElementById("link") as unknown as HTMLElement;
  const away = document.getElementById("away") as unknown as HTMLElement;
  let active: HTMLElement = away;
  Object.defineProperty(document, "activeElement", { get: () => active, configurable: true });

  let latest: MobileComposerCollapse | null = null;
  let drawerOpen = false;
  let focusEditorCalls = 0;
  const focusEditor = () => {
    focusEditorCalls += 1;
  };

  function Host({ drawerOpen: open }: { drawerOpen: boolean }) {
    latest = useMobileComposerCollapse({ enabled: true, drawerOpen: open, focusEditor });
    return null;
  }

  const container = document.getElementById("root") as unknown as HTMLElement;
  const root: Root = createRoot(container);
  const render = async () => {
    await act(async () => {
      root.render(createElement(Host, { drawerOpen }));
    });
  };
  await render();

  const flush = async () => {
    await act(async () => {
      const pending = frames.splice(0, frames.length);
      for (const frame of pending) frame();
    });
  };

  const focusEvent = (target: HTMLElement) =>
    ({ target, currentTarget: surface }) as unknown as Parameters<MobileComposerCollapse["onFocus"]>[0];

  const scheduleBlur = async () => {
    await act(async () => {
      latest?.onBlur(focusEvent(active));
    });
  };

  let mounted = true;
  const unmount = async () => {
    if (!mounted) return;
    await act(async () => {
      root.unmount();
    });
    mounted = false;
  };

  return {
    collapse: () => {
      if (!latest) throw new Error("hook not mounted");
      return latest;
    },
    focusEditor: async () => {
      active = editor;
      await act(async () => {
        latest?.onFocus(focusEvent(editor));
      });
    },
    focusButton: async () => {
      active = picker;
      await act(async () => {
        latest?.onFocus(focusEvent(picker));
      });
    },
    focusLink: async () => {
      active = link;
      await act(async () => {
        latest?.onFocus(focusEvent(link));
      });
    },
    blur: async () => {
      await scheduleBlur();
      await flush();
    },
    scheduleBlur,
    setDrawerOpen: async (open: boolean) => {
      drawerOpen = open;
      // The real drawer is in the DOM while it is open, and the hook also reads
      // that: a blur must not collapse the pill while a sheet is on screen.
      const existing = document.querySelector("[data-slot='drawer-content']");
      if (open && !existing) {
        const node = document.createElement("div");
        node.setAttribute("data-slot", "drawer-content");
        document.body.append(node);
      } else if (!open) existing?.remove();
      await render();
    },
    pointerDown: async (target) => {
      let defaultPrevented = false;
      const node = target === "surface" ? surface : target === "editor" ? editor : picker;
      await act(async () => {
        latest?.onPointerDown({
          target: node,
          preventDefault: () => {
            defaultPrevented = true;
          },
        } as unknown as Parameters<MobileComposerCollapse["onPointerDown"]>[0]);
      });
      return defaultPrevented;
    },
    focusEditorCalls: () => focusEditorCalls,
    moveFocusOutside: () => {
      active = away;
    },
    advance: (ms: number) => {
      now += ms;
    },
    canceledFrameHandles: () => [...canceledFrameHandles],
    cleanup: async () => {
      await unmount();
      Object.defineProperty(globalThis.performance, "now", { value: realNow, configurable: true });
      Object.assign(globalThis, saved);
    },
  };
}

describe("useMobileComposerCollapse", () => {
  let harness: Harness | null = null;

  afterEach(async () => {
    await harness?.cleanup();
    harness = null;
  });

  test("starts as a pill and expands when the writing surface takes focus", async () => {
    harness = await mount();
    expect(harness.collapse().collapsed).toBe(true);
    await harness.focusEditor();
    expect(harness.collapse().collapsed).toBe(false);
    expect(harness.collapse().focused).toBe(true);
  });

  test("a tap that lands on one of its own buttons does not expand it", async () => {
    harness = await mount();
    await harness.focusButton();
    expect(harness.collapse().collapsed).toBe(true);
    expect(harness.collapse().focused).toBe(false);
  });

  test("a tap on a link inside it does not expand it, so the link stays under the finger", async () => {
    harness = await mount();
    await harness.focusLink();
    expect(harness.collapse().collapsed).toBe(true);
    expect(harness.collapse().focused).toBe(false);
  });

  test("lets native editor taps place the caret and focuses only collapsed dead zones", async () => {
    harness = await mount();

    expect(await harness.pointerDown("editor")).toBe(false);
    expect(await harness.pointerDown("button")).toBe(false);
    expect(harness.focusEditorCalls()).toBe(0);

    expect(await harness.pointerDown("surface")).toBe(true);
    expect(harness.focusEditorCalls()).toBe(1);
  });

  test("collapses back once focus leaves for good", async () => {
    harness = await mount();
    await harness.focusEditor();
    harness.moveFocusOutside();
    await harness.blur();
    expect(harness.collapse().collapsed).toBe(true);
    expect(harness.collapse().focused).toBe(false);
  });

  test("stays expanded while focus is still inside the composer", async () => {
    harness = await mount();
    await harness.focusEditor();
    await harness.focusButton();
    await harness.blur();
    expect(harness.collapse().collapsed).toBe(false);
  });

  test("stays expanded while a picker drawer holds the focus", async () => {
    harness = await mount();
    await harness.focusEditor();
    await harness.setDrawerOpen(true);
    harness.moveFocusOutside();
    await harness.blur();
    expect(harness.collapse().collapsed).toBe(false);
  });

  test("survives the drawer's exit animation, then collapses once the grace window passes", async () => {
    harness = await mount();
    await harness.focusEditor();
    await harness.setDrawerOpen(true);
    await harness.setDrawerOpen(false);
    harness.moveFocusOutside();

    harness.advance(DRAWER_CLOSE_GRACE_MS - 100);
    await harness.blur();
    expect(harness.collapse().collapsed).toBe(false);

    harness.advance(200);
    await harness.blur();
    expect(harness.collapse().collapsed).toBe(true);
  });

  test("cancels a pending blur frame when the composer unmounts", async () => {
    harness = await mount();
    await harness.focusEditor();
    harness.moveFocusOutside();
    await harness.scheduleBlur();

    await harness.cleanup();

    expect(harness.canceledFrameHandles()).toEqual([1]);
  });
});
