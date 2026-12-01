/**
 * The Recents row swipe on a real (linkedom) DOM with a mounted React root.
 * Runs in its own process in the per-file UI sweep so the renderer state it
 * leaves behind cannot reach another test file.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";

let flagEnabled = true;
mock.module("@/lib/chat-v1", () => ({ isChatV1Enabled: () => flagEnabled }));
mock.module("@/stores/auth-store", () => ({ useAuthStore: { getState: () => ({ user: null }) } }));
const haptic = mock((_intensity: string) => {});
mock.module("@/lib/haptics", () => ({ haptic }));
const { useMobileRowSwipe } = await import("../use-mobile-row-swipe");

const ROW_WIDTH = 390;

describe("a row swipe only starts on the row, never on the back edge", () => {
  let teardown: (() => Promise<void>) | null = null;

  afterEach(async () => {
    await teardown?.();
    teardown = null;
    haptic.mockClear();
    flagEnabled = true;
  });

  /** Drags one finger rightward across a Recents row and reports what the row did. */
  async function dragRight(fromX: number, toX: number): Promise<{ leading: number; trailing: number }> {
    const { document, window } = parseHTML('<html><body><ul id="root"></ul></body></html>');
    const installed = { document, window, HTMLElement: window.HTMLElement, Event: window.Event } as const;
    const saved = Object.fromEntries(
      [...Object.keys(installed), "IS_REACT_ACT_ENVIRONMENT"].map((key) => [
        key,
        (globalThis as Record<string, unknown>)[key],
      ]),
    );
    Object.assign(globalThis, installed, { IS_REACT_ACT_ENVIRONMENT: true });
    const counts = { leading: 0, trailing: 0 };

    function Row() {
      const ref = useRef<HTMLLIElement | null>(null);
      useMobileRowSwipe(ref, {
        enabled: true,
        leadingWidth: 76,
        trailingWidth: 148,
        onLeadingCommit: () => {
          counts.leading += 1;
        },
        onTrailingCommit: () => {
          counts.trailing += 1;
        },
      });
      return createElement("li", { ref });
    }

    const container = document.getElementById("root") as unknown as HTMLElement;
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(Row));
    });
    const node = container.querySelector("li") as unknown as HTMLElement;
    Object.assign(node, {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: ROW_WIDTH, height: 72, right: ROW_WIDTH, bottom: 72 }),
    });
    teardown = async () => {
      await act(async () => root.unmount());
      Object.assign(globalThis, saved);
    };

    let time = 0;
    const touch = (type: string, x: number): Event => {
      const event = new window.Event(type, { bubbles: true, cancelable: true });
      const points = [{ clientX: x, clientY: 40 }];
      time += 16;
      Object.defineProperties(event, {
        touches: { value: type === "touchend" ? [] : points },
        changedTouches: { value: points },
        timeStamp: { value: time },
      });
      return event as unknown as Event;
    };

    await act(async () => {
      node.dispatchEvent(touch("touchstart", fromX));
      for (let x = fromX + 20; x < toX; x += 20) node.dispatchEvent(touch("touchmove", x));
      node.dispatchEvent(touch("touchmove", toX));
      node.dispatchEvent(touch("touchend", toX));
    });
    return counts;
  }

  test("a back swipe from the screen's left edge never toggles the chat's read state", async () => {
    // The edge swipe that pops a chat keeps running rightward over Recents
    // once the back lands, across the very row the user came from.
    expect(await dragRight(6, 320)).toEqual({ leading: 0, trailing: 0 });
    expect(await dragRight(20, 320)).toEqual({ leading: 0, trailing: 0 });
    expect(haptic).not.toHaveBeenCalled();
  });

  test("the same long swipe started on the row still runs the leading action", async () => {
    expect(await dragRight(40, 340)).toEqual({ leading: 1, trailing: 0 });
    expect(haptic).toHaveBeenCalledWith("light");
  });
  test("flag-off swipe commits keep main haptics unchanged", async () => {
    flagEnabled = false;
    expect(await dragRight(40, 340)).toEqual({ leading: 1, trailing: 0 });
    expect(haptic).not.toHaveBeenCalled();
  });
});
