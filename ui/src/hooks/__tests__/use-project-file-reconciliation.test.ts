import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  createCoalescedProjectFileRefresh,
  projectFileReconciliationDelays,
  TERMINAL_PROJECT_FILE_RECONCILIATION_DELAYS_MS,
  useProjectFileReconciliation,
} from "../use-project-file-reconciliation";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;

let restoreTimers: (() => void) | null = null;

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  restoreTimers?.();
  restoreTimers = null;
});

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("projectFileReconciliationDelays", () => {
  it("uses one light refresh while a turn is running", () => {
    expect(projectFileReconciliationDelays("running")).toEqual([750]);
  });

  it("does not schedule correctness polling before a turn starts or while it awaits input", () => {
    expect(projectFileReconciliationDelays(null)).toEqual([]);
    expect(projectFileReconciliationDelays("queued")).toEqual([]);
    expect(projectFileReconciliationDelays("awaiting_user")).toEqual([]);
  });

  it("uses a named bounded terminal schedule that covers the observed 6.2s publication gap", () => {
    expect(projectFileReconciliationDelays("idle")).toEqual(TERMINAL_PROJECT_FILE_RECONCILIATION_DELAYS_MS);
    expect(TERMINAL_PROJECT_FILE_RECONCILIATION_DELAYS_MS.at(-1)).toBeGreaterThan(6200);
  });
});

describe("createCoalescedProjectFileRefresh", () => {
  it("keeps at most one refresh in flight and one queued follow-up", async () => {
    const first = deferred();
    const second = deferred();
    const refreshes = [first, second];
    let refreshCount = 0;
    let refreshStartCount = 0;
    const reconciler = createCoalescedProjectFileRefresh(
      () => refreshes[refreshCount++]?.promise ?? Promise.resolve(),
      () => {
        refreshStartCount += 1;
      },
    );

    reconciler.request();
    reconciler.request();
    reconciler.request();
    expect(refreshCount).toBe(1);
    expect(refreshStartCount).toBe(1);

    first.resolve();
    await flushPromises();
    expect(refreshCount).toBe(2);
    expect(refreshStartCount).toBe(2);

    second.resolve();
    await flushPromises();
    expect(refreshCount).toBe(2);
  });

  it("logs a transient rejection and still drains the queued follow-up", async () => {
    const first = deferred();
    const second = deferred();
    const failure = new Error("temporary refresh failure");
    const errors: unknown[] = [];
    let refreshCount = 0;
    const reconciler = createCoalescedProjectFileRefresh(
      () => {
        refreshCount += 1;
        return refreshCount === 1 ? first.promise : second.promise;
      },
      () => undefined,
      (error) => errors.push(error),
    );

    reconciler.request();
    reconciler.request();
    first.reject(failure);
    await flushPromises();

    expect(errors).toEqual([failure]);
    expect(refreshCount).toBe(2);
    second.resolve();
    await flushPromises();
  });

  it("reports reconciliation completion after the authorized refresh settles", async () => {
    const refresh = deferred();
    let settled = 0;
    const reconciler = createCoalescedProjectFileRefresh(
      () => refresh.promise,
      () => undefined,
      () => undefined,
      () => {
        settled += 1;
      },
    );

    reconciler.request();
    expect(settled).toBe(0);
    refresh.resolve();
    await flushPromises();
    expect(settled).toBe(1);
  });
});

describe("useProjectFileReconciliation", () => {
  it("takes the signal at enable time as its baseline and refreshes only after a later signal", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    const timers: Array<() => void> = [];
    // linkedom's window falls through to globalThis, so this replaces the real
    // timer for the whole process; put it back when the test ends.
    const realSetTimeout = globalThis.setTimeout;
    restoreTimers = () => {
      globalThis.setTimeout = realSetTimeout;
    };
    window.setTimeout = ((callback: () => void) => {
      timers.push(callback);
      return timers.length;
    }) as typeof window.setTimeout;
    Object.assign(globalThis, { document, window });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    mountedRoot = createRoot(container);
    const refreshFiles = mock(async () => undefined);
    const View = ({ enabled, signalKey }: { enabled: boolean; signalKey: string }) => {
      useProjectFileReconciliation({ enabled, signalKey, status: "idle", refreshFiles });
      return null;
    };

    await act(async () => mountedRoot?.render(createElement(View, { enabled: false, signalKey: "3:0" })));
    await act(async () => mountedRoot?.render(createElement(View, { enabled: true, signalKey: "3:0" })));
    expect(timers).toHaveLength(0);

    await act(async () => mountedRoot?.render(createElement(View, { enabled: true, signalKey: "4:0" })));
    expect(timers).toHaveLength(4);
    await act(async () => timers[0]?.());
    expect(refreshFiles).toHaveBeenCalledTimes(1);
  });

  it("schedules terminal reconciliation when status changes after the enable baseline", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    const timers: Array<() => void> = [];
    const realSetTimeout = globalThis.setTimeout;
    restoreTimers = () => {
      globalThis.setTimeout = realSetTimeout;
    };
    window.setTimeout = ((callback: () => void) => {
      timers.push(callback);
      return timers.length;
    }) as typeof window.setTimeout;
    Object.assign(globalThis, { document, window });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    mountedRoot = createRoot(container);
    const refreshFiles = mock(async () => undefined);
    const View = ({ status }: { status: "running" | "idle" }) => {
      useProjectFileReconciliation({ enabled: true, signalKey: "K", status, refreshFiles });
      return null;
    };

    await act(async () => mountedRoot?.render(createElement(View, { status: "running" })));
    expect(timers).toHaveLength(0);

    await act(async () => mountedRoot?.render(createElement(View, { status: "idle" })));
    expect(timers).toHaveLength(TERMINAL_PROJECT_FILE_RECONCILIATION_DELAYS_MS.length);
    await act(async () => timers[0]?.());
    expect(refreshFiles).toHaveBeenCalledTimes(1);
  });
});
