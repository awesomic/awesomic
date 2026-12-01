/**
 * A tab that comes back must ask the server whether the session is still there,
 * but only when it genuinely went away and only once per window of time.
 * The throttle and the signed-out guard are what keep this from turning every
 * alt-tab into a request, so they are asserted against the hook's own predicate.
 */
import { describe, expect, it, spyOn } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { useAuthStore } from "@/stores/auth-store";
import {
  MIN_RECHECK_GAP_MS,
  useSessionFocusRecheck as SessionFocusRecheck,
  shouldRecheckSessionOnFocus,
} from "../use-session-focus-recheck";

const T0 = 1_700_000_000_000;

describe("re-checking the session on tab focus", () => {
  it("checks when a hidden tab comes back signed in", () => {
    expect(
      shouldRecheckSessionOnFocus({ wentHidden: true, signedIn: true, lastCheckedAt: T0, now: T0 + 120_000 }),
    ).toBe(true);
  });

  it("does not check on a visibility event that never hid the tab", () => {
    // A tab that was already visible emits `visible` without ever going hidden;
    // treating that as a return would re-check on every spurious event.
    expect(
      shouldRecheckSessionOnFocus({ wentHidden: false, signedIn: true, lastCheckedAt: T0, now: T0 + 500_000 }),
    ).toBe(false);
  });

  it("does not check for a signed-out visitor", () => {
    expect(
      shouldRecheckSessionOnFocus({ wentHidden: true, signedIn: false, lastCheckedAt: T0, now: T0 + 500_000 }),
    ).toBe(false);
  });

  it("throttles a burst of window switches to exactly one request", () => {
    // The tab was away long enough for the session to have expired, so the first
    // return must check. The nineteen switches after it must not.
    let lastCheckedAt = T0 - MIN_RECHECK_GAP_MS;
    const switches = [1_000, 3_000, 6_000, 12_000, 25_000, 40_000, 55_000].map((offset) => {
      const now = T0 + offset;
      const checked = shouldRecheckSessionOnFocus({ wentHidden: true, signedIn: true, lastCheckedAt, now });
      if (checked) lastCheckedAt = now;
      return checked;
    });
    expect(switches.filter(Boolean)).toHaveLength(1);
    expect(switches[0]).toBe(true);
    // And it becomes eligible again once the gap has passed.
    expect(
      shouldRecheckSessionOnFocus({
        wentHidden: true,
        signedIn: true,
        lastCheckedAt,
        now: lastCheckedAt + MIN_RECHECK_GAP_MS,
      }),
    ).toBe(true);
  });
});

/**
 * Which store action the hook reaches for is the whole point of this PR, and a
 * test of the predicate cannot see it. `checkSession` raises `isLoading`, and
 * `StudioRootShell` renders a spinner instead of `<Outlet/>` while that flag is
 * set — so the wrong action here silently unmounts the entire app on every tab
 * return. Asserted against the mounted hook, not the exported predicate.
 */
describe("which check a returning tab reaches for", () => {
  it("probes with the silent revalidation, never the boot check", async () => {
    const parsed = parseHTML("<!doctype html><html><body></body></html>");
    Object.assign(globalThis, {
      window: parsed.window,
      document: parsed.document,
      navigator: parsed.window.navigator,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const state = useAuthStore.getState();
    const called: string[] = [];
    const silent = spyOn(state, "revalidateSession").mockImplementation(async () => {
      called.push("revalidateSession");
    });
    const boot = spyOn(state, "checkSession").mockImplementation(async () => {
      called.push("checkSession");
    });
    useAuthStore.setState({ user: { id: "user-a" } as never, token: "live-token" });

    const container = parsed.document.createElement("div");
    parsed.document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(SessionFocusRecheck));
    });

    try {
      // Hide, wait out the throttle, come back.
      parsed.document.dispatchEvent(new parsed.window.Event("visibilitychange"));
      Object.defineProperty(parsed.document, "visibilityState", { value: "hidden", configurable: true });
      parsed.document.dispatchEvent(new parsed.window.Event("visibilitychange"));
      Object.defineProperty(parsed.document, "visibilityState", { value: "visible", configurable: true });
      await act(async () => {
        parsed.document.dispatchEvent(new parsed.window.Event("visibilitychange"));
      });

      expect(called).toEqual(["revalidateSession"]);
    } finally {
      await act(async () => root.unmount());
      silent.mockRestore();
      boot.mockRestore();
    }
  });
});
