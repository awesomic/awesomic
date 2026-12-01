/**
 * Logic-only tests for `use-preview-chrome-autohide`. The hook's React
 * lifecycle (idle timer, scroll-message listener, pointer handlers) is thin DOM
 * glue over two pure decisions — `isPreviewChromePinned` (when the floating
 * chrome must stay put) and `isPreviewScrollAdvance` (whether a scroll report is
 * a real scroll vs the load/resize baseline) — plus the idle constant.
 * Render-level coverage would need happy-dom + renderHook, not in this setup.
 */

import { describe, expect, test } from "bun:test";
import {
  focusPinsChrome,
  isMessageFromIframe,
  isPreviewChromePinned,
  isPreviewScrollAdvance,
  PREVIEW_CHROME_IDLE_MS,
} from "../use-preview-chrome-autohide";

describe("isPreviewChromePinned", () => {
  const IDLE = { hoveringChrome: false, focusWithinChrome: false, isCommentMode: false, hasOpenPopover: false };

  test("unpinned when idle: no hover, no focus, no comment mode, no popover", () => {
    expect(isPreviewChromePinned(IDLE)).toBe(false);
  });

  test("pinned while pointer is over the chrome", () => {
    expect(isPreviewChromePinned({ ...IDLE, hoveringChrome: true })).toBe(true);
  });

  test("pinned while keyboard focus is inside the chrome (Tab must not hide a focused control)", () => {
    expect(isPreviewChromePinned({ ...IDLE, focusWithinChrome: true })).toBe(true);
  });

  test("pinned in comment mode so the bar stays for pin placement", () => {
    expect(isPreviewChromePinned({ ...IDLE, isCommentMode: true })).toBe(true);
  });

  test("pinned while a header popover (share/version/page) is open", () => {
    expect(isPreviewChromePinned({ ...IDLE, hasOpenPopover: true })).toBe(true);
  });
});

describe("focusPinsChrome", () => {
  test("the mount autofocus (no interaction yet) never pins, even when focus-visible", () => {
    expect(focusPinsChrome(false, true)).toBe(false);
  });

  test("a keyboard-focused control pins only once the user has interacted post-mount", () => {
    expect(focusPinsChrome(true, true)).toBe(true);
  });

  test("no keyboard focus in the chrome never pins", () => {
    expect(focusPinsChrome(true, false)).toBe(false);
    expect(focusPinsChrome(false, false)).toBe(false);
  });
});

describe("isMessageFromIframe", () => {
  const win = {} as Window;
  const other = {} as Window;

  test("accepts a message whose source is our iframe's window", () => {
    expect(isMessageFromIframe(win, win as unknown as MessageEventSource)).toBe(true);
  });

  test("rejects a different window's message (e.g. the background split-view iframe)", () => {
    expect(isMessageFromIframe(win, other as unknown as MessageEventSource)).toBe(false);
  });

  test("fails closed when there is no iframe (non-HTML preview) — never accepts", () => {
    expect(isMessageFromIframe(null, other as unknown as MessageEventSource)).toBe(false);
    expect(isMessageFromIframe(undefined, null)).toBe(false);
  });
});

describe("isPreviewScrollAdvance", () => {
  test("a report at the very top never hides (load, resize, or scroll-to-top)", () => {
    expect(isPreviewScrollAdvance(null, 0)).toBe(false);
    expect(isPreviewScrollAdvance(200, 0)).toBe(false);
  });

  test("a repeated scrollTop (resize/ResizeObserver repost) is not an advance", () => {
    expect(isPreviewScrollAdvance(120, 120)).toBe(false);
  });

  test("scrolling down to a new position hides the chrome", () => {
    expect(isPreviewScrollAdvance(0, 40)).toBe(true);
    expect(isPreviewScrollAdvance(40, 400)).toBe(true);
  });

  test("first report already scrolled (missed load baseline) still hides", () => {
    expect(isPreviewScrollAdvance(null, 200)).toBe(true);
  });
});

describe("PREVIEW_CHROME_IDLE_MS", () => {
  test("keeps the chrome up for the agreed idle window before hiding", () => {
    expect(PREVIEW_CHROME_IDLE_MS).toBe(6000);
  });
});
