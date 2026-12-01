/**
 * What a caught render error logs and reports, in the order React really calls things: the root's
 * `onCaughtError` first, then the boundary's `componentDidCatch` (#5308). A chunk stall that the one
 * guarded reload heals must not reach Sentry, through either log; one the reload cannot heal must.
 *
 * Rendered for real through `react-dom/client`: `renderToString` never calls either hook.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { installFakeTimers } from "../../../test-utils/fake-timers";
import { makeStorage } from "../../../test-utils/storage-polyfill";

const actualSentry = await import("../../../lib/sentry");
const captureReactError = mock<typeof actualSentry.captureReactError>(() => null);
mock.module("../../../lib/sentry", () => ({ ...actualSentry, captureReactError }));

const {
  CHUNK_RELOAD_COOLDOWN_MS,
  CHUNK_RELOAD_LANDING_GRACE_MS,
  CHUNK_RELOAD_STORAGE_KEY,
  ErrorBoundary,
  chunkReloadDidNotLand,
  logCaughtRenderError,
} = await import("../ErrorBoundary");

const { document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
const win = document.defaultView as unknown as Window & Record<string, unknown>;
(globalThis as unknown as { document: Document }).document = document;
(globalThis as unknown as { window: Window }).window = win;
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// linkedom's `defaultView` proxies `globalThis`, so the overrides below land on the real global
// object. Put the originals back afterwards: a getter-only `sessionStorage` left behind breaks the
// next file in the same process that assigns its own storage polyfill.
const OVERRIDDEN = ["location", "sessionStorage"] as const;
const originals = new Map(OVERRIDDEN.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
afterAll(() => {
  for (const [name, descriptor] of originals) {
    delete (globalThis as Record<string, unknown>)[name];
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  }
});

const STALL = "Failed to fetch dynamically imported module: no response after 30000ms on screen";
let reloads = 0;
let storage: Storage | null = null;

beforeEach(() => {
  reloads = 0;
  storage = makeStorage();
  Object.defineProperty(win, "location", { configurable: true, value: { reload: () => reloads++ } });
  Object.defineProperty(win, "sessionStorage", {
    configurable: true,
    get: () => {
      if (!storage) throw new DOMException("denied", "SecurityError");
      return storage;
    },
  });
  captureReactError.mockClear();
});

afterEach(() => {
  chunkReloadDidNotLand();
});

/** Mounts a boundary over a child that throws `error`, with the app's root error hook. */
function renderThrowing(error: Error) {
  function Boom(): React.ReactElement {
    throw error;
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host, { onCaughtError: logCaughtRenderError });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const infos = spyOn(console, "info").mockImplementation(() => {});
  try {
    act(() =>
      root.render(
        <ErrorBoundary>
          <Boom />
        </ErrorBoundary>,
      ),
    );
    return { errors: errors.mock.calls.length, infos: infos.mock.calls.length };
  } finally {
    errors.mockRestore();
    infos.mockRestore();
    act(() => root.unmount());
  }
}

// The silence is bounded: a reload the user cancelled (a leave-page prompt answered "Stay") left
// them on a broken page, so after the grace the error is reported once after all.
describe("a requested reload that does not land", () => {
  function stallWithClock(landed: boolean) {
    const clock = installFakeTimers();
    let errors: ReturnType<typeof spyOn> | null = null;
    try {
      renderThrowing(new Error(STALL));
      errors = spyOn(console, "error").mockImplementation(() => {});
      expect(reloads).toBe(1);
      expect(captureReactError).not.toHaveBeenCalled();
      if (landed) win.dispatchEvent(new (win as unknown as { Event: typeof Event }).Event("pagehide"));
      clock.advanceBy(CHUNK_RELOAD_LANDING_GRACE_MS - 1);
      expect(captureReactError).not.toHaveBeenCalled();
      clock.advanceBy(1);
      clock.advanceBy(CHUNK_RELOAD_LANDING_GRACE_MS * 10);
      return errors.mock.calls.length;
    } finally {
      errors?.mockRestore();
      clock.restore();
    }
  }

  test("is reported once after the grace, tagged as a reload that did not land", () => {
    const errorLogs = stallWithClock(false);
    expect(captureReactError).toHaveBeenCalledTimes(1);
    expect(captureReactError.mock.calls[0]?.[2]).toEqual({ chunk_reload: "did_not_land" });
    expect(errorLogs).toBe(1);
  });

  // Sentry's console capture files a logged Error and marks it captured, so a log before the tagged
  // capture would send the untagged event and drop the tagged one.
  test("captures the tagged report before it logs the error", () => {
    const order: string[] = [];
    captureReactError.mockImplementation(() => {
      order.push("capture");
      return null;
    });
    const clock = installFakeTimers();
    let errors: ReturnType<typeof spyOn> | null = null;
    try {
      renderThrowing(new Error(STALL));
      errors = spyOn(console, "error").mockImplementation(() => {
        order.push("log");
      });
      clock.advanceBy(CHUNK_RELOAD_LANDING_GRACE_MS);
      expect(order).toEqual(["capture", "log"]);
    } finally {
      errors?.mockRestore();
      clock.restore();
      captureReactError.mockImplementation(() => null);
    }
  });

  test("reports nothing when the reload lands (the page hid)", () => {
    const errorLogs = stallWithClock(true);
    expect(captureReactError).not.toHaveBeenCalled();
    expect(errorLogs).toBe(0);
  });

  // Cancelled reload, then the user navigates on and hits a different crash before the grace ends:
  // the late report of the first crash must not put its reference on the second crash's screen.
  test("a late report keeps its reference off a different crash shown since", () => {
    const stall = new Error(STALL);
    const other = new Error("Cannot read properties of undefined");
    captureReactError.mockImplementation((error) => (error === stall ? "ref-stall" : "ref-other"));
    let current: Error | null = stall;
    function Page(): React.ReactElement {
      if (current) throw current;
      return <p>page</p>;
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host, { onCaughtError: logCaughtRenderError });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const infos = spyOn(console, "info").mockImplementation(() => {});
    const clock = installFakeTimers();
    const view = (key: string) => (
      <ErrorBoundary resetKey={key} fallback={(_error, _reset, reference) => <p id="ref">{reference ?? "none"}</p>}>
        <Page />
      </ErrorBoundary>
    );
    try {
      act(() => root.render(view("/a")));
      expect(reloads).toBe(1);
      current = other;
      act(() => root.render(view("/b")));
      expect(host.querySelector("#ref")?.textContent).toBe("ref-other");
      act(() => clock.advanceBy(CHUNK_RELOAD_LANDING_GRACE_MS));
      expect(captureReactError).toHaveBeenCalledTimes(2);
      expect(host.querySelector("#ref")?.textContent).toBe("ref-other");
    } finally {
      clock.restore();
      errors.mockRestore();
      infos.mockRestore();
      captureReactError.mockImplementation(() => null);
      act(() => root.unmount());
    }
  });
});

describe("a caught render error", () => {
  test("a chunk stall that starts the tab's first reload is logged at info, not reported", () => {
    const seen = renderThrowing(new Error(STALL));
    expect(reloads).toBe(1);
    expect(seen.errors).toBe(0);
    expect(seen.infos).toBe(1);
    expect(captureReactError).not.toHaveBeenCalled();
  });

  test("a second chunk stall inside the cooldown is reported and does not reload again", () => {
    storage?.setItem(CHUNK_RELOAD_STORAGE_KEY, String(Date.now() - CHUNK_RELOAD_COOLDOWN_MS + 5_000));
    const seen = renderThrowing(new Error(STALL));
    expect(reloads).toBe(0);
    expect(seen.errors).toBeGreaterThan(0);
    expect(captureReactError).toHaveBeenCalledTimes(1);
  });

  test("an ordinary render error is reported as before and never reloads", () => {
    const seen = renderThrowing(new Error("Cannot read properties of undefined"));
    expect(reloads).toBe(0);
    expect(seen.errors).toBeGreaterThan(0);
    expect(captureReactError).toHaveBeenCalledTimes(1);
  });

  test("with session storage that rejects writes the stall is reported, not thrown", () => {
    const full = makeStorage();
    full.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    storage = full;
    const seen = renderThrowing(new Error(STALL));
    expect(reloads).toBe(0);
    expect(seen.errors).toBeGreaterThan(0);
    expect(captureReactError).toHaveBeenCalledTimes(1);
  });

  test("with no session storage the stall is reported, because no reload can be guarded", () => {
    storage = null;
    const seen = renderThrowing(new Error(STALL));
    expect(reloads).toBe(0);
    expect(seen.errors).toBeGreaterThan(0);
    expect(captureReactError).toHaveBeenCalledTimes(1);
  });
});
