/**
 * Behaviour of the desktop task-activity poll.
 *
 * These live under `hooks/` on purpose: the CI `UI suites` lane excludes
 * `components` and `pages` but not `hooks`, so this file actually runs. The
 * behaviour under test is the one that decided this change existed — one small
 * page per tick, never the cache walk, never an overlapping request — so a test
 * that never executes would be worse than no test at all.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useTaskStore } from "@/stores/task-store";

const calls: Array<{ limit?: number; creator?: string; cursor?: string }> = [];
let nextCursor: string | null = null;
let pending: Array<() => void> = [];
let hold = false;
let failNext = false;

mock.module("@/api/tasks", () => ({
  fetchTaskPage: async (options?: { limit?: number; creator?: string; cursor?: string }) => {
    calls.push({ ...(options?.limit !== undefined ? { limit: options.limit } : {}), ...options });
    if (failNext) {
      failNext = false;
      throw new Error("network down");
    }
    if (hold) {
      // A held request: no further tick may start another one until this settles.
      return new Promise((resolve) => {
        pending.push(() => resolve({ tasks: [], nextCursor }));
      });
    }
    return { tasks: [], nextCursor };
  },
}));

const {
  DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS,
  DESKTOP_TASK_ACTIVITY_HIDDEN_POLL_INTERVAL_MS,
  DESKTOP_TASK_ACTIVITY_POLL_PAGE_SIZE,
  desktopTaskPollIntervalMs,
  shouldSkipDesktopTaskPoll,
  useDesktopTaskActivityPoll,
} = await import("../use-desktop-task-activity-poll");

interface Timer {
  id: number;
  cb: () => void;
  fireAt: number;
}

let root: Root;
let now = 0;
let nextId = 1;
let timers: Timer[] = [];
let originalSetTimeout: typeof globalThis.setTimeout;
let originalClearTimeout: typeof globalThis.clearTimeout;
let originalVisibility: PropertyDescriptor | undefined;
let originalAddEventListener: typeof globalThis.document.addEventListener;
let visibilityListener: EventListener | undefined;

function advance(ms: number): void {
  now += ms;
  const due = timers.filter((t) => t.fireAt <= now);
  timers = timers.filter((t) => t.fireAt > now);
  for (const timer of due) timer.cb();
}

function setVisibility(value: DocumentVisibilityState): void {
  Object.defineProperty(globalThis.document, "visibilityState", { get: () => value, configurable: true });
}

function Harness(): null {
  useDesktopTaskActivityPoll(true);
  return null;
}

beforeEach(async () => {
  calls.length = 0;
  pending = [];
  hold = false;
  failNext = false;
  nextCursor = null;
  now = 0;
  nextId = 1;
  timers = [];
  useTaskStore.setState({ tasks: [], creatorFilter: "" });

  const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as typeof HTMLElement;
  originalVisibility = Object.getOwnPropertyDescriptor(globalThis.document, "visibilityState");
  setVisibility("visible");

  originalSetTimeout = globalThis.setTimeout;
  originalClearTimeout = globalThis.clearTimeout;
  const fakeSetTimeout = ((cb: () => void, ms?: number) => {
    const id = nextId++;
    timers.push({ id, cb, fireAt: now + (ms ?? 0) });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof globalThis.setTimeout;
  const fakeClearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    timers = timers.filter((t) => t.id !== id);
  }) as typeof globalThis.clearTimeout;
  globalThis.setTimeout = fakeSetTimeout;
  globalThis.clearTimeout = fakeClearTimeout;
  // The hook schedules through `window`, not `globalThis`, and `globalThis.window`
  // is linkedom's window here — so the stub has to land on that object too.
  Object.assign(globalThis.window, { setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout });

  // linkedom's dispatchEvent throws on its own Event shape, so the
  // visibilitychange handler is captured and invoked directly. That is the same
  // function the real event would reach.
  originalAddEventListener = globalThis.document.addEventListener;
  globalThis.document.addEventListener = ((type: string, handler: EventListener) => {
    if (type === "visibilitychange") visibilityListener = handler;
    return originalAddEventListener.call(globalThis.document, type, handler);
  }) as typeof globalThis.document.addEventListener;

  root = createRoot(document.getElementById("root") as HTMLElement);
  await act(async () => root.render(<Harness />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
  globalThis.document.addEventListener = originalAddEventListener;
  visibilityListener = undefined;
  if (originalVisibility) Object.defineProperty(globalThis.document, "visibilityState", originalVisibility);
});

describe("desktop task-activity poll policy", () => {
  test("polls fast in the foreground and slowly when hidden", () => {
    expect(desktopTaskPollIntervalMs("visible")).toBe(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS);
    expect(desktopTaskPollIntervalMs("hidden")).toBe(DESKTOP_TASK_ACTIVITY_HIDDEN_POLL_INTERVAL_MS);
    expect(desktopTaskPollIntervalMs("visible")).toBeLessThan(desktopTaskPollIntervalMs("hidden"));
  });

  test("skips a tick that would overlap an in-flight request", () => {
    expect(shouldSkipDesktopTaskPoll(false)).toBe(false);
    expect(shouldSkipDesktopTaskPoll(true)).toBe(true);
  });
});

describe("desktop task-activity poll", () => {
  test("asks for one small page per tick", async () => {
    expect(calls).toHaveLength(0);

    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));

    expect(calls).toHaveLength(1);
    expect(calls[0]?.limit).toBe(DESKTOP_TASK_ACTIVITY_POLL_PAGE_SIZE);
    expect(calls[0]?.limit).toBeLessThan(200);
  });

  test("never follows nextCursor, which is what made the old poll expensive", async () => {
    nextCursor = "cursor-page-2";

    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));
    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));

    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.cursor).toBeUndefined();
  });

  test("does not start a second request while one is still in flight", async () => {
    hold = true;
    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));
    expect(calls).toHaveLength(1);
    expect(pending).toHaveLength(1);

    // Three more cadence windows pass while the first request is still open.
    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));
    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));
    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));
    expect(calls).toHaveLength(1);

    // Once it settles, the next tick works again.
    await act(async () => pending.shift()?.());
    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));
    expect(calls).toHaveLength(2);
  });

  test("keeps the timer chain running while a request hangs, and resumes once it settles", async () => {
    hold = true;
    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));
    expect(calls).toHaveLength(1);

    // A request that never settles must not stop the timer chain: each tick is
    // skipped, but the next one is still armed.
    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));
    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));
    expect(calls).toHaveLength(1);

    hold = false;
    // Let the hook's `finally` run before the clock moves: `inFlight` clears in a
    // microtask, not synchronously.
    await act(async () => pending.shift()?.());
    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));
    expect(calls).toHaveLength(2);
  });

  test("slows to the hidden cadence while the window is minimized, without stopping", async () => {
    // Hide first, so the next wait is measured from a tick that arms while hidden.
    setVisibility("hidden");
    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));
    expect(calls).toHaveLength(1);

    // Only 15s of the 60s hidden wait has elapsed: no second request.
    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));
    expect(calls).toHaveLength(1);

    await act(async () => advance(DESKTOP_TASK_ACTIVITY_HIDDEN_POLL_INTERVAL_MS));
    expect(calls).toHaveLength(2);
  });

  test("polls as soon as the window comes back instead of waiting out the hidden wait", async () => {
    setVisibility("hidden");
    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));
    expect(calls).toHaveLength(1);

    // A minimized window is now waiting out a full hidden cadence...
    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));
    expect(calls).toHaveLength(1);

    // ...but bringing it forward must not wait for the remainder of that wait.
    setVisibility("visible");
    await act(async () => {
      visibilityListener?.(new Event("visibilitychange") as unknown as Event);
    });
    expect(calls).toHaveLength(2);
  });

  test("carries the creator filter so a filtered view is not overwritten", async () => {
    useTaskStore.setState({ creatorFilter: "teammate-7" });

    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));

    expect(calls[0]?.creator).toBe("teammate-7");
  });

  test("keeps polling after a failed tick and never surfaces the failure", async () => {
    failNext = true;
    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));
    expect(calls).toHaveLength(1);

    await act(async () => advance(DESKTOP_TASK_ACTIVITY_POLL_INTERVAL_MS));
    expect(calls).toHaveLength(2);
  });
});
