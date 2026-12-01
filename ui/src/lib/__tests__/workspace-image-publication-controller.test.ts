import { describe, expect, test } from "bun:test";
import type { WorkspaceFailureKind } from "../workspace-failure";
import {
  createWorkspaceImagePublicationController,
  IMAGE_PUBLICATION_BUDGET_MS,
  IMAGE_PUBLICATION_NOT_FOUND_AT_MS,
  IMAGE_PUBLICATION_TRANSIENT_BACKOFF_MS,
  type WorkspaceImageProbeResult,
} from "../workspace-image-publication-controller";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flush(): Promise<void> {
  for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
}

/** A probe that never answers, to exercise the deadline's abort. */
const HANG = "hang" as const;
/** A probe that rejects, to exercise the transient path. */
const REJECT = "reject" as const;

type ProbeOutcome = WorkspaceImageProbeResult | typeof HANG | typeof REJECT;

function harness(outcomes: ProbeOutcome[]) {
  let now = 0;
  let timerId = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const phases: Array<{ phase: string; failure?: WorkspaceFailureKind }> = [];
  const probeTimes: number[] = [];
  const probeSignals: AbortSignal[] = [];
  let readyCount = 0;
  let probeCount = 0;

  const controller = createWorkspaceImagePublicationController({
    probe: async (signal) => {
      probeSignals.push(signal);
      probeTimes.push(now);
      const outcome = outcomes[probeCount++] ?? "not_found";
      if (outcome === HANG) return new Promise<WorkspaceImageProbeResult>(() => {});
      if (outcome === REJECT) throw new Error("probe failed");
      return outcome;
    },
    onPhaseChange: (phase, failure) => {
      phases.push({ phase, failure });
    },
    onReady: () => {
      readyCount += 1;
    },
    now: () => now,
    setTimer: (callback, delay) => {
      timerId += 1;
      timers.set(timerId, { at: now + delay, callback });
      return timerId as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer) => {
      timers.delete(timer as unknown as number);
    },
  });

  const advanceTo = async (target: number) => {
    now = target;
    const due = [...timers.entries()]
      .filter(([, timer]) => timer.at <= now)
      .sort((left, right) => left[1].at - right[1].at);
    for (const [id, timer] of due) {
      // A timer another callback already cleared must not fire.
      if (!timers.has(id)) continue;
      timers.delete(id);
      timer.callback();
      await flush();
    }
  };

  return {
    controller,
    phases,
    probeTimes,
    probeSignals,
    timers,
    advanceTo,
    get probeCount() {
      return probeCount;
    },
    get readyCount() {
      return readyCount;
    },
    get lastPhase() {
      return phases.at(-1);
    },
  };
}

describe("workspace image publication controller", () => {
  test("uses the bounded 404 publication schedule and then exhausts", async () => {
    const h = harness(Array(5).fill("not_found"));
    h.controller.begin();
    await flush();

    for (const at of [1000, 3000, 7000, 12000]) await h.advanceTo(at);

    expect(IMAGE_PUBLICATION_NOT_FOUND_AT_MS).toEqual([0, 1000, 3000, 7000, 12000]);
    expect(h.probeTimes).toEqual([0, 1000, 3000, 7000, 12000]);
    expect(h.probeCount).toBe(5);
    expect(h.lastPhase).toEqual({ phase: "exhausted", failure: "not_found" });
    expect(h.timers.size).toBe(0);
  });

  test("transient failures back off without consuming a 404 slot", async () => {
    const h = harness(["transient", "not_found", "ready"]);
    h.controller.begin();
    await flush();

    await h.advanceTo(1000);
    await h.advanceTo(2000);

    expect(h.readyCount).toBe(1);
    expect(h.lastPhase).toEqual({ phase: "ready", failure: undefined });
  });

  test("a publication that only fails transiently gives up inside the budget", async () => {
    const h = harness(Array(20).fill("transient"));
    h.controller.begin();
    await flush();

    for (const at of [1000, 3000, 7000, 15000, 27000]) await h.advanceTo(at);

    expect(IMAGE_PUBLICATION_TRANSIENT_BACKOFF_MS).toEqual([1000, 2000, 4000, 8000, 12000]);
    expect(h.probeTimes).toEqual([0, 1000, 3000, 7000, 15000, 27000]);
    expect(h.lastPhase).toEqual({ phase: "exhausted", failure: "transient" });
    expect(h.timers.size).toBe(0);
  });

  test("the deadline aborts a probe that is still in flight", async () => {
    const h = harness([HANG]);
    h.controller.begin();
    await flush();

    await h.advanceTo(IMAGE_PUBLICATION_BUDGET_MS);

    expect(h.probeSignals.at(-1)?.aborted).toBe(true);
    expect(h.lastPhase).toEqual({ phase: "exhausted", failure: "transient" });
    expect(h.timers.size).toBe(0);
  });

  test("the deadline is absolute, so interleaved outcomes cannot outlive the budget", async () => {
    const h = harness([
      "transient",
      "not_found",
      "transient",
      "not_found",
      "transient",
      "not_found",
      "transient",
      "not_found",
    ]);
    h.controller.begin();
    await flush();

    for (const at of [1000, 2000, 4000, 6000, 10000, 14000, 22000, 27000]) await h.advanceTo(at);

    expect(h.lastPhase?.phase).toBe("exhausted");
    expect(h.probeTimes.at(-1)).toBeLessThanOrEqual(IMAGE_PUBLICATION_BUDGET_MS);
    expect(h.timers.size).toBe(0);
  });

  test("a denied read gives up without another attempt", async () => {
    const h = harness(["forbidden", "ready"]);
    h.controller.begin();
    await flush();

    expect(h.probeCount).toBe(1);
    expect(h.lastPhase).toEqual({ phase: "exhausted", failure: "forbidden" });
    expect(h.timers.size).toBe(0);
  });

  test("a permanent unavailable response exhausts without polling", async () => {
    const h = harness(["unavailable", "ready"]);
    h.controller.begin();
    await flush();

    expect(h.probeCount).toBe(1);
    expect(h.lastPhase).toEqual({ phase: "exhausted", failure: "unavailable" });
    expect(h.timers.size).toBe(0);
  });

  test("a probe that rejects is an ordinary transient failure", async () => {
    const h = harness([REJECT, REJECT, "ready"]);
    h.controller.begin();
    await flush();

    await h.advanceTo(1000);
    await h.advanceTo(3000);

    expect(h.probeCount).toBe(3);
    expect(h.readyCount).toBe(1);
    expect(h.phases.map((entry) => entry.phase)).toContain("waiting");
  });

  test("a ready hint revives an exhausted publication through a fresh probe", async () => {
    const h = harness([...Array(5).fill("not_found"), "ready"]);
    h.controller.begin();
    await flush();
    for (const at of [1000, 3000, 7000, 12000]) await h.advanceTo(at);
    expect(h.lastPhase?.phase).toBe("exhausted");

    h.controller.signalReady();
    await flush();

    expect(h.probeCount).toBe(6);
    expect(h.readyCount).toBe(1);
    expect(h.lastPhase).toEqual({ phase: "ready", failure: undefined });
  });

  test("a ready hint revives a publication without extending its budget", async () => {
    const h = harness(Array(20).fill("transient"));
    h.controller.begin();
    await flush();
    for (const at of [1000, 3000, 7000, 15000, 27000]) await h.advanceTo(at);
    expect(h.lastPhase?.phase).toBe("exhausted");

    h.controller.signalReady();
    await flush();

    // The revived publication gets the budget that was left, not a new one.
    expect(h.probeTimes.at(-1)).toBe(27000);
    expect(h.lastPhase?.phase).toBe("waiting");

    await h.advanceTo(IMAGE_PUBLICATION_BUDGET_MS);

    expect(h.probeTimes.at(-1)).toBeLessThanOrEqual(IMAGE_PUBLICATION_BUDGET_MS);
    expect(h.lastPhase?.phase).toBe("exhausted");
    expect(h.timers.size).toBe(0);
  });

  test("the deadline outlives a successful probe: the bytes still have to arrive", async () => {
    const h = harness(["ready"]);
    h.controller.begin();
    await flush();

    expect(h.readyCount).toBe(1);
    // The probe is done; the publication is not. The deadline stays armed.
    await h.advanceTo(IMAGE_PUBLICATION_BUDGET_MS);

    expect(h.lastPhase).toEqual({ phase: "exhausted", failure: "transient" });
  });

  test("a hint after the budget is spent starts a fresh bounded publication", async () => {
    const h = harness([HANG, "ready"]);
    h.controller.begin();
    await flush();

    await h.advanceTo(IMAGE_PUBLICATION_BUDGET_MS);
    expect(h.lastPhase).toEqual({ phase: "exhausted", failure: "transient" });

    // The file reached Files minutes later: its exact ready event starts a new publication.
    await h.advanceTo(10 * 60_000);
    h.controller.signalReady();
    await flush();

    expect(h.probeCount).toBe(2);
    expect(h.probeTimes.at(-1)).toBe(10 * 60_000);
    expect(h.readyCount).toBe(1);
    expect(h.lastPhase).toEqual({ phase: "ready", failure: undefined });
    // The new publication has its own deadline, so it still ends.
    await h.advanceTo(10 * 60_000 + IMAGE_PUBLICATION_BUDGET_MS);
    expect(h.lastPhase).toEqual({ phase: "exhausted", failure: "transient" });
    expect(h.timers.size).toBe(0);
  });

  test("a hint before any publication started does not start one", async () => {
    const h = harness(["ready"]);
    h.controller.signalReady();
    await flush();

    expect(h.probeCount).toBe(0);
    expect(h.timers.size).toBe(0);
  });

  test("begin starts a new budget", async () => {
    const h = harness(Array(20).fill("transient"));
    h.controller.begin();
    await flush();
    for (const at of [1000, 3000, 7000, 15000, 27000]) await h.advanceTo(at);
    expect(h.lastPhase?.phase).toBe("exhausted");
    const probesBefore = h.probeCount;

    h.controller.begin();
    await flush();

    // A new publication probes again and gets a fresh deadline.
    expect(h.probeCount).toBe(probesBefore + 1);
    expect(h.probeTimes.at(-1)).toBe(27000);
    expect(h.timers.size).toBeGreaterThan(0);
  });

  test("authorization failure stops retries and ignores later hints", async () => {
    const h = harness(["unauthorized", "ready"]);
    h.controller.begin();
    await flush();
    h.controller.signalReady();
    await flush();

    expect(h.probeCount).toBe(1);
    expect(h.readyCount).toBe(0);
    expect(h.lastPhase).toEqual({ phase: "unauthorized", failure: "unauthorized" });
    expect(h.timers.size).toBe(0);
  });

  test("cancel ignores a stale probe completion", async () => {
    const first = deferred<WorkspaceImageProbeResult>();
    let readyCount = 0;
    const controller = createWorkspaceImagePublicationController({
      probe: async () => first.promise,
      onPhaseChange: () => {},
      onReady: () => {
        readyCount += 1;
      },
    });

    controller.begin();
    controller.cancel();
    first.resolve("ready");
    await flush();

    expect(readyCount).toBe(0);
  });

  test("coalesces a ready hint received during an in-flight probe", async () => {
    const first = deferred<WorkspaceImageProbeResult>();
    let probeCount = 0;
    let readyCount = 0;
    const controller = createWorkspaceImagePublicationController({
      probe: async () => {
        probeCount += 1;
        return probeCount === 1 ? first.promise : "ready";
      },
      onPhaseChange: () => {},
      onReady: () => {
        readyCount += 1;
      },
    });

    controller.begin();
    controller.signalReady();
    first.resolve("not_found");
    await flush();
    await flush();

    expect(probeCount).toBe(2);
    expect(readyCount).toBe(1);
  });
});
