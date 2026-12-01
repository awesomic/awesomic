import { describe, expect, it } from "bun:test";
import {
  createPendingFileOpenController,
  type PendingFileOpenControllerState,
  type PendingFileOpenProbeResult,
  type PendingFileOpenRequest,
} from "../pending-file-open-controller";
import type { PreviewMissReason } from "../preview-miss-reason";

const RETRY_AT_MS = [0, 1000, 3000, 7000, 12000] as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/**
 * A probe deferred whose `resolve` accepts the boolean almost every case here
 * cares about, and normalizes it to the controller's result shape AT RESOLVE
 * TIME. Mapping through `.then()` instead would insert an extra microtask and
 * desynchronize `flushPromises()` from the controller's own await chain.
 */
function probeDeferred() {
  const inner = deferred<PendingFileOpenProbeResult>();
  return {
    promise: inner.promise,
    reject: inner.reject,
    resolve: (outcome: boolean | PendingFileOpenProbeResult) =>
      inner.resolve(
        typeof outcome === "boolean" ? (outcome ? { exists: true } : { exists: false, reason: null }) : outcome,
      ),
  };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

/** The miss shape for the cases that assert a reason reaches `onNotFound`. */
function missWithReason(reason: PreviewMissReason): PendingFileOpenProbeResult {
  return { exists: false, reason };
}

function harness(
  probes: Array<ReturnType<typeof probeDeferred>>,
  options: {
    findProjectPathEndingWith?: Parameters<typeof createPendingFileOpenController>[0]["findProjectPathEndingWith"];
  } = {},
) {
  let now = 0;
  let timerId = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const opened: PendingFileOpenRequest[] = [];
  const states: PendingFileOpenControllerState[] = [];
  const probeSignals: AbortSignal[] = [];
  const probedPaths: string[] = [];
  const notFoundPaths: string[] = [];
  const notFoundReasons: Array<PreviewMissReason | null> = [];
  const unavailablePaths: string[] = [];
  let probeCount = 0;

  const controller = createPendingFileOpenController({
    probe: (_sessionId, path, signal) => {
      probeSignals.push(signal);
      probedPaths.push(path);
      const probe = probes[probeCount++];
      if (!probe) throw new Error("Unexpected probe");
      return probe.promise;
    },
    isAuthorizationFailure: (error) =>
      (error as { status?: number }).status === 401 || (error as { status?: number }).status === 403,
    onOpen: (request) => opened.push(request),
    onNotFound: (path, reason) => {
      notFoundPaths.push(path);
      notFoundReasons.push(reason);
    },
    onUnavailable: (path) => unavailablePaths.push(path),
    findProjectPathEndingWith: async () => null,
    ...options,
    onStateChange: (state) => states.push(state),
    retryAtMs: RETRY_AT_MS,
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

  const advanceTo = (target: number) => {
    now = target;
    const due = [...timers.entries()]
      .filter(([, timer]) => timer.at <= now)
      .sort((left, right) => left[1].at - right[1].at);
    for (const [id, timer] of due) {
      timers.delete(id);
      timer.callback();
    }
  };

  return {
    controller,
    opened,
    states,
    probeSignals,
    probedPaths,
    notFoundPaths,
    notFoundReasons,
    unavailablePaths,
    probeCount: () => probeCount,
    advanceTo,
  };
}

const REQUEST: PendingFileOpenRequest = {
  sessionId: "session-1",
  path: "design.md",
  waitForReady: true,
  isKnownPath: true,
};

describe("pending file open controller", () => {
  it("probes candidates sequentially and opens the successful full path", async () => {
    const exact = probeDeferred();
    const fallback = probeDeferred();
    const test = harness([exact, fallback]);

    test.controller.begin({
      ...REQUEST,
      path: "hero.png",
      waitForReady: false,
      isKnownPath: false,
      probeCandidates: [
        { path: "hero.png", isKnownPath: false },
        { path: "images/hero.png", isKnownPath: true },
      ],
    });
    exact.resolve(false);
    await flushPromises();
    fallback.resolve(true);
    await flushPromises();

    expect(test.probedPaths).toEqual(["hero.png", "images/hero.png"]);
    expect(test.opened[0]).toMatchObject({ path: "images/hero.png", isKnownPath: true });
  });

  it("reports the final actual candidate when every probe misses", async () => {
    const exact = probeDeferred();
    const fallback = probeDeferred();
    const test = harness([exact, fallback]);

    test.controller.begin({
      ...REQUEST,
      path: "hero.png",
      waitForReady: false,
      probeCandidates: [
        { path: "hero.png", isKnownPath: false },
        { path: "images/hero.png", isKnownPath: false },
      ],
    });
    exact.resolve(false);
    await flushPromises();
    fallback.resolve(false);
    await flushPromises();

    expect(test.notFoundPaths).toEqual(["images/hero.png"]);
  });

  it("reports the miss in place, so the link can say why it did not open", async () => {
    const exact = probeDeferred();
    const test = harness([exact]);
    test.controller.begin({
      sessionId: "session-1",
      path: "index.html",
      waitForReady: false,
      isKnownPath: true,
    });
    await flushPromises();
    exact.resolve(missWithReason("workspace_gone_no_durable_copy"));
    await flushPromises();

    // The toast is not enough: the failure rides the state the link renders.
    expect(test.states.at(-1)).toEqual({ kind: "exhausted", path: "index.html", failure: "not_found" });
  });

  it("hands the final miss reason to onNotFound so the user hears the real cause", async () => {
    const exact = probeDeferred();
    const test = harness([exact]);
    test.controller.begin({
      sessionId: "session-1",
      path: "index.html",
      waitForReady: false,
      isKnownPath: true,
    });
    await flushPromises();
    exact.resolve(missWithReason("workspace_gone_no_durable_copy"));
    await flushPromises();

    expect(test.notFoundPaths).toEqual(["index.html"]);
    expect(test.notFoundReasons).toEqual(["workspace_gone_no_durable_copy"]);
  });

  it("hands the reply's named folders to the project search", async () => {
    const exact = probeDeferred();
    const searched: Array<readonly string[]> = [];
    const test = harness([exact], {
      findProjectPathEndingWith: async (_sessionId, _path, replyFolders) => {
        searched.push(replyFolders);
        return null;
      },
    });
    test.controller.begin({
      sessionId: "session-1",
      path: "01-intro/SCRIPT.md",
      waitForReady: false,
      isKnownPath: false,
      searchProject: true,
      replyFolders: ["videos/deep-scripts"],
    });
    exact.resolve(false);
    await flushPromises();
    await flushPromises();

    expect(searched).toEqual([["videos/deep-scripts"]]);
  });

  it("opens the one project file a bare link names from another folder", async () => {
    const exact = probeDeferred();
    const found = probeDeferred();
    const searched: string[] = [];
    const test = harness([exact, found], {
      findProjectPathEndingWith: async (_sessionId, path) => {
        searched.push(path);
        return `flyers/${path}`;
      },
    });
    test.controller.begin({
      sessionId: "session-1",
      path: "flyer.jpg",
      waitForReady: false,
      isKnownPath: false,
      searchProject: true,
    });
    exact.resolve(missWithReason("not_in_project_files"));
    await flushPromises();
    await flushPromises();
    found.resolve(true);
    await flushPromises();

    expect(searched).toEqual(["flyer.jpg"]);
    expect(test.probedPaths).toEqual(["flyer.jpg", "flyers/flyer.jpg"]);
    expect(test.opened).toMatchObject([{ path: "flyers/flyer.jpg", isKnownPath: false }]);
    expect(test.notFoundPaths).toEqual([]);
  });

  it("reports the clicked path and its reason when the project names no other file", async () => {
    const exact = probeDeferred();
    const test = harness([exact], { findProjectPathEndingWith: async () => null });
    test.controller.begin({
      sessionId: "session-1",
      path: "flyer.jpg",
      waitForReady: false,
      isKnownPath: false,
      searchProject: true,
    });
    exact.resolve(missWithReason("not_in_project_files"));
    await flushPromises();
    await flushPromises();

    expect(test.notFoundPaths).toEqual(["flyer.jpg"]);
    expect(test.notFoundReasons).toEqual(["not_in_project_files"]);
    expect(test.opened).toEqual([]);
  });

  it("says why at the clicked link when its fallback misses and the project search finds nothing", async () => {
    const exact = probeDeferred();
    const fallback = probeDeferred();
    const test = harness([exact, fallback], { findProjectPathEndingWith: async () => null });
    test.controller.begin({
      sessionId: "session-1",
      path: "flyer.jpg",
      waitForReady: false,
      isKnownPath: false,
      searchProject: true,
      probeCandidates: [
        { path: "flyer.jpg", isKnownPath: false },
        { path: "images/flyer.jpg", isKnownPath: false },
      ],
    });
    exact.resolve(false);
    await flushPromises();
    fallback.resolve(missWithReason("not_in_project_files"));
    await flushPromises();
    await flushPromises();

    expect(test.probedPaths).toEqual(["flyer.jpg", "images/flyer.jpg"]);
    // The link renders the failure only for its own path, not the fallback probed last.
    expect(test.states.at(-1)).toEqual({ kind: "exhausted", path: "flyer.jpg", failure: "not_found" });
  });

  it("treats a failed file-list lookup as no match and still reports the miss", async () => {
    const exact = probeDeferred();
    const test = harness([exact], {
      findProjectPathEndingWith: async () => {
        throw new Error("list failed");
      },
    });
    test.controller.begin({
      sessionId: "session-1",
      path: "flyer.jpg",
      waitForReady: false,
      isKnownPath: false,
      searchProject: true,
    });
    exact.resolve(false);
    await flushPromises();
    await flushPromises();
    await flushPromises();

    expect(test.notFoundPaths).toEqual(["flyer.jpg"]);
  });

  it("searches the project once: a found path that misses too is the final miss", async () => {
    const exact = probeDeferred();
    const found = probeDeferred();
    let searches = 0;
    const test = harness([exact, found], {
      findProjectPathEndingWith: async () => {
        searches += 1;
        return "flyers/flyer.jpg";
      },
    });
    test.controller.begin({
      sessionId: "session-1",
      path: "flyer.jpg",
      waitForReady: false,
      isKnownPath: false,
      searchProject: true,
    });
    exact.resolve(false);
    await flushPromises();
    await flushPromises();
    found.resolve(missWithReason("durable_blob_missing"));
    await flushPromises();

    expect(searches).toBe(1);
    expect(test.notFoundPaths).toEqual(["flyers/flyer.jpg"]);
    expect(test.notFoundReasons).toEqual(["durable_blob_missing"]);
  });

  it("never searches the project for a post-write open, which waits for its exact path", async () => {
    const exact = probeDeferred();
    let searches = 0;
    const test = harness([exact], {
      findProjectPathEndingWith: async () => {
        searches += 1;
        return "flyers/flyer.jpg";
      },
    });
    test.controller.begin({
      sessionId: "session-1",
      path: "flyer.jpg",
      waitForReady: true,
      isKnownPath: true,
      searchProject: true,
    });
    exact.resolve(false);
    await flushPromises();

    expect(searches).toBe(0);
    expect(test.probedPaths).toEqual(["flyer.jpg"]);
  });

  it("never searches the project for a picked path, which opens only as named", async () => {
    const exact = probeDeferred();
    let searches = 0;
    const test = harness([exact], {
      findProjectPathEndingWith: async () => {
        searches += 1;
        return "backup/index.html";
      },
    });
    test.controller.begin({ sessionId: "session-1", path: "index.html", waitForReady: false, isKnownPath: false });
    exact.resolve(missWithReason("not_in_project_files"));
    await flushPromises();
    await flushPromises();

    expect(searches).toBe(0);
    expect(test.notFoundPaths).toEqual(["index.html"]);
    expect(test.opened).toEqual([]);
  });

  it("lets the running search, not a ready event's probe miss, settle the click", async () => {
    const exact = probeDeferred();
    const readyProbe = probeDeferred();
    const found = probeDeferred();
    let resolveSearch!: (path: string | null) => void;
    const test = harness([exact, readyProbe, found], {
      findProjectPathEndingWith: () =>
        new Promise((resolve) => {
          resolveSearch = resolve;
        }),
    });
    test.controller.begin({
      sessionId: "session-1",
      path: "flyer.jpg",
      waitForReady: false,
      isKnownPath: false,
      searchProject: true,
    });
    exact.resolve(false);
    await flushPromises();
    test.controller.signalReady("session-1", ["flyer.jpg"]);
    readyProbe.resolve(false);
    await flushPromises();
    expect(test.notFoundPaths).toEqual([]);

    resolveSearch("flyers/flyer.jpg");
    await flushPromises();
    found.resolve(true);
    await flushPromises();

    expect(test.probedPaths).toEqual(["flyer.jpg", "flyer.jpg", "flyers/flyer.jpg"]);
    expect(test.opened).toMatchObject([{ path: "flyers/flyer.jpg" }]);
    expect(test.notFoundPaths).toEqual([]);
  });

  it("drops a project search that a newer click overtook", async () => {
    const first = probeDeferred();
    const second = probeDeferred();
    let resolveSearch!: (path: string | null) => void;
    const test = harness([first, second], {
      findProjectPathEndingWith: () =>
        new Promise((resolve) => {
          resolveSearch = resolve;
        }),
    });
    test.controller.begin({
      sessionId: "session-1",
      path: "flyer.jpg",
      waitForReady: false,
      isKnownPath: false,
      searchProject: true,
    });
    first.resolve(false);
    await flushPromises();
    test.controller.begin({ sessionId: "session-1", path: "brief.md", waitForReady: false, isKnownPath: true });
    resolveSearch("flyers/flyer.jpg");
    await flushPromises();
    second.resolve(true);
    await flushPromises();

    expect(test.probedPaths).toEqual(["flyer.jpg", "brief.md"]);
    expect(test.opened).toMatchObject([{ path: "brief.md" }]);
    expect(test.notFoundPaths).toEqual([]);
  });

  it("reports a null reason when the miss named no state", async () => {
    const exact = probeDeferred();
    const test = harness([exact]);
    test.controller.begin({
      sessionId: "session-1",
      path: "index.html",
      waitForReady: false,
      isKnownPath: true,
    });
    await flushPromises();
    exact.resolve(false);
    await flushPromises();

    expect(test.notFoundReasons).toEqual([null]);
  });

  for (const status of [401, 403, 500]) {
    it(`does not probe a fallback after a thrown ${status}`, async () => {
      const exact = probeDeferred();
      const fallback = probeDeferred();
      const test = harness([exact, fallback]);

      test.controller.begin({
        ...REQUEST,
        path: "hero.png",
        waitForReady: false,
        probeCandidates: [
          { path: "hero.png", isKnownPath: false },
          { path: "images/hero.png", isKnownPath: false },
        ],
      });
      exact.reject({ status });
      await flushPromises();

      expect(test.probedPaths).toEqual(["hero.png"]);
      expect(test.unavailablePaths).toEqual(["hero.png"]);
    });
  }

  it("ends the click when the reply-folder file errors instead of opening a same-named root file", async () => {
    // A missing file is a 404 miss, so a thrown probe usually means the right
    // file exists but failed: falling through would open another chat's file.
    const guessed = probeDeferred();
    const exact = probeDeferred();
    const test = harness([guessed, exact]);

    test.controller.begin({
      ...REQUEST,
      path: "index.html",
      waitForReady: false,
      probeCandidates: [
        { path: "reports/index.html", isKnownPath: false },
        { path: "index.html", isKnownPath: false },
      ],
    });
    guessed.reject({ status: 500 });
    await flushPromises();

    expect(test.probedPaths).toEqual(["reports/index.html"]);
    expect(test.opened).toEqual([]);
    expect(test.unavailablePaths).toEqual(["reports/index.html"]);
  });

  it("stops at an authorization failure even on a guessed candidate", async () => {
    const guessed = probeDeferred();
    const exact = probeDeferred();
    const test = harness([guessed, exact]);

    test.controller.begin({
      ...REQUEST,
      path: "index.html",
      waitForReady: false,
      probeCandidates: [
        { path: "reports/index.html", isKnownPath: false },
        { path: "index.html", isKnownPath: false },
      ],
    });
    guessed.reject({ status: 401 });
    await flushPromises();

    expect(test.probedPaths).toEqual(["reports/index.html"]);
    expect(test.unavailablePaths).toEqual(["reports/index.html"]);
  });

  it("retries only the exact path after a transient publication probe failure", async () => {
    const exact = probeDeferred();
    const retry = probeDeferred();
    const test = harness([exact, retry]);

    test.controller.begin({
      ...REQUEST,
      path: "hero.png",
      probeCandidates: [
        { path: "hero.png", isKnownPath: false },
        { path: "images/hero.png", isKnownPath: false },
      ],
    });
    exact.reject({ status: 500 });
    await flushPromises();
    expect(test.probedPaths).toEqual(["hero.png"]);
    expect(test.unavailablePaths).toEqual([]);

    test.advanceTo(1000);
    retry.resolve(true);
    await flushPromises();

    expect(test.probedPaths).toEqual(["hero.png", "hero.png"]);
    expect(test.opened[0]).toMatchObject({ path: "hero.png" });
  });

  it("recognizes readiness for a fallback candidate", async () => {
    const exact = probeDeferred();
    const fallback = probeDeferred();
    const readyProbe = probeDeferred();
    const test = harness([exact, fallback, readyProbe]);
    test.controller.begin({
      ...REQUEST,
      path: "hero.png",
      probeCandidates: [
        { path: "hero.png", isKnownPath: false },
        { path: "images/hero.png", isKnownPath: true },
      ],
    });
    exact.resolve(false);
    await flushPromises();
    fallback.resolve(false);
    await flushPromises();
    test.controller.signalReady("session-1", ["images/hero.png"]);
    readyProbe.resolve(true);
    await flushPromises();
    expect(test.probedPaths).toEqual(["hero.png", "images/hero.png", "images/hero.png"]);
    expect(test.opened[0]).toMatchObject({ path: "images/hero.png" });
  });

  it("restarts each bounded retry cycle from the exact path", async () => {
    const probes = Array.from({ length: 4 }, () => probeDeferred());
    const test = harness(probes);
    test.controller.begin({
      ...REQUEST,
      path: "hero.png",
      probeCandidates: [
        { path: "hero.png", isKnownPath: false },
        { path: "images/hero.png", isKnownPath: false },
      ],
    });
    probes[0]?.resolve(false);
    await flushPromises();
    probes[1]?.resolve(false);
    await flushPromises();
    test.advanceTo(1000);
    probes[2]?.resolve(false);
    await flushPromises();
    probes[3]?.resolve(true);
    await flushPromises();

    expect(test.probedPaths).toEqual(["hero.png", "images/hero.png", "hero.png", "images/hero.png"]);
    expect(test.opened[0]).toMatchObject({ path: "images/hero.png" });
  });
  it("coalesces a matching project event into an immediate authorized retry", async () => {
    const first = probeDeferred();
    const second = probeDeferred();
    const test = harness([first, second]);

    test.controller.begin(REQUEST);
    first.resolve(false);
    await flushPromises();
    test.controller.signalReady("session-1", ["design.md"]);
    second.resolve(true);
    await flushPromises();

    expect(test.probeCount()).toBe(2);
    expect(test.opened).toEqual([REQUEST]);
  });

  it("opens through the bounded fallback schedule when the project event is dropped", async () => {
    const first = probeDeferred();
    const second = probeDeferred();
    const test = harness([first, second]);

    test.controller.begin(REQUEST);
    first.resolve(false);
    await flushPromises();
    test.advanceTo(1000);
    second.resolve(true);
    await flushPromises();

    expect(test.probeCount()).toBe(2);
    expect(test.opened).toEqual([REQUEST]);
  });

  it("cancels a stale request when a newer click starts", async () => {
    const stale = probeDeferred();
    const current = probeDeferred();
    const test = harness([stale, current]);

    test.controller.begin(REQUEST);
    test.controller.begin({ ...REQUEST, path: "notes.md" });
    expect(test.probeSignals[0]?.aborted).toBe(true);
    current.resolve(true);
    stale.resolve(true);
    await flushPromises();

    expect(test.opened.map((request) => request.path)).toEqual(["notes.md"]);
  });

  it("exhausts once and ignores later readiness events until an explicit retry", async () => {
    const probes = Array.from({ length: RETRY_AT_MS.length }, () => probeDeferred());
    const retry = probeDeferred();
    const test = harness([...probes, retry]);

    test.controller.begin(REQUEST);
    for (let index = 0; index < probes.length; index += 1) {
      probes[index]?.resolve(false);
      await flushPromises();
      const nextAt = RETRY_AT_MS[index + 1];
      if (nextAt !== undefined) test.advanceTo(nextAt);
    }

    expect(test.states.at(-1)).toEqual({ kind: "exhausted", path: "design.md", failure: null });
    expect(test.probeCount()).toBe(RETRY_AT_MS.length);
    test.controller.signalReady("session-1", ["design.md"]);
    expect(test.probeCount()).toBe(RETRY_AT_MS.length);

    test.controller.begin(REQUEST);
    retry.resolve(true);
    await flushPromises();
    expect(test.opened).toEqual([REQUEST]);
  });
});
