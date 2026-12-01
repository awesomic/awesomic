import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SiteManifest } from "@/lib/artifact-manifest-types";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { readPersistedManifestState } from "../manifest-persistence";
import { MAX_ZOOM, MIN_ZOOM, usePreviewStore } from "../preview-store";

function makeManifest(pages = 1): SiteManifest {
  return {
    runId: "run-x",
    pages: Array.from({ length: pages }, (_, i) => ({
      slug: `p${i + 1}`,
      title: `Page ${i + 1}`,
      path: `ui_design_p_${i + 1}/index.html`,
    })),
  } as unknown as SiteManifest;
}

describe("triggerRefresh (debounced for SSE bursts)", () => {
  type TimerCallback = () => void;
  interface FakeTimer {
    id: number;
    callback: TimerCallback;
    fireAt: number;
  }

  let now = 0;
  let nextTimerId = 1;
  let timers: FakeTimer[] = [];
  let originalSetTimeout: typeof setTimeout;
  let originalClearTimeout: typeof clearTimeout;

  beforeEach(() => {
    now = 0;
    nextTimerId = 1;
    timers = [];
    originalSetTimeout = globalThis.setTimeout;
    originalClearTimeout = globalThis.clearTimeout;
    (globalThis as unknown as { setTimeout: unknown }).setTimeout = ((callback: TimerCallback, ms: number) => {
      const id = nextTimerId++;
      timers.push({ id, callback, fireAt: now + ms });
      return id;
    }) as unknown as typeof setTimeout;
    (globalThis as unknown as { clearTimeout: unknown }).clearTimeout = ((id: number) => {
      timers = timers.filter((timer) => timer.id !== id);
    }) as unknown as typeof clearTimeout;
    usePreviewStore.setState({ refreshKey: 0 });
  });

  afterEach(() => {
    usePreviewStore.setState({ refreshKey: 0 });
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  });

  function advanceTimersBy(ms: number): void {
    now += ms;
    const ready = timers.filter((timer) => timer.fireAt <= now);
    timers = timers.filter((timer) => timer.fireAt > now);
    for (const timer of ready) timer.callback();
  }

  test("debounces rapid calls into a single refresh bump", () => {
    const { triggerRefresh } = usePreviewStore.getState();
    const before = usePreviewStore.getState().refreshKey;
    // Simulate a burst of 20 SSE artifact events firing within 50ms.
    for (let i = 0; i < 20; i++) triggerRefresh();
    // Still zero immediately — debounce window is 300ms.
    expect(usePreviewStore.getState().refreshKey).toBe(before);
    advanceTimersBy(350);
    // Single increment — not 20.
    expect(usePreviewStore.getState().refreshKey).toBe(before + 1);
  });

  test("sequential non-overlapping calls each bump once", () => {
    const { triggerRefresh } = usePreviewStore.getState();
    const before = usePreviewStore.getState().refreshKey;
    triggerRefresh();
    advanceTimersBy(350);
    triggerRefresh();
    advanceTimersBy(350);
    expect(usePreviewStore.getState().refreshKey).toBe(before + 2);
  });

  test("a second call within debounce window resets the timer (NOT additive)", () => {
    const { triggerRefresh } = usePreviewStore.getState();
    const before = usePreviewStore.getState().refreshKey;
    triggerRefresh();
    advanceTimersBy(150);
    triggerRefresh(); // resets timer
    advanceTimersBy(150);
    // Still zero — second call reset the window; ~300ms haven't elapsed from THAT call.
    expect(usePreviewStore.getState().refreshKey).toBe(before);
    advanceTimersBy(200);
    expect(usePreviewStore.getState().refreshKey).toBe(before + 1);
  });
});

describe("triggerArtifactRefresh (per-artboard 409 isolation)", () => {
  // Load-bearing multi-page invariant: calling triggerArtifactRefresh for
  // one (runId, phase) must NOT bump the key for any other artboard. The
  // whole point of introducing this alongside the global triggerRefresh
  // was to scope canvas-409 reloads to a single iframe — testing this
  // explicitly so a future refactor can't silently regress to the global
  // bump that reloaded every multi-page iframe for a single conflict.

  beforeEach(() => {
    usePreviewStore.setState({ refreshKeyByArtifact: {}, refreshKey: 0 });
  });

  afterEach(() => {
    usePreviewStore.setState({ refreshKeyByArtifact: {}, refreshKey: 0 });
  });

  test("increments only the targeted (runId, phase) key — other keys untouched", () => {
    const { triggerArtifactRefresh } = usePreviewStore.getState();
    triggerArtifactRefresh("r1", "p1");
    triggerArtifactRefresh("r2", "p2");
    triggerArtifactRefresh("r1", "p1");
    const { refreshKeyByArtifact } = usePreviewStore.getState();
    expect(refreshKeyByArtifact["r1/p1"]).toBe(2);
    expect(refreshKeyByArtifact["r2/p2"]).toBe(1);
  });

  test("same runId, different phase — treated as distinct artboards", () => {
    // Multi-page layouts can have many phases under one runId (ui_design_p_home,
    // ui_design_p_pricing, …). They share the run but render different files;
    // a 409 on one must not reload the others.
    const { triggerArtifactRefresh } = usePreviewStore.getState();
    triggerArtifactRefresh("r1", "ui_design_p_home");
    triggerArtifactRefresh("r1", "ui_design_p_pricing");
    const { refreshKeyByArtifact } = usePreviewStore.getState();
    expect(refreshKeyByArtifact["r1/ui_design_p_home"]).toBe(1);
    expect(refreshKeyByArtifact["r1/ui_design_p_pricing"]).toBe(1);
  });

  test("does NOT bump the global refreshKey — leaves unrelated iframes alone", () => {
    // This is the contract that makes 409 recovery multi-page-safe. The
    // global refreshKey drives EVERY IframeView mounted in the app; the
    // whole point of triggerArtifactRefresh is NOT touching it.
    const { triggerArtifactRefresh } = usePreviewStore.getState();
    const before = usePreviewStore.getState().refreshKey;
    triggerArtifactRefresh("r1", "p1");
    expect(usePreviewStore.getState().refreshKey).toBe(before);
  });

  test("not debounced — every call is authoritative", () => {
    // Unlike triggerRefresh (SSE bursts), triggerArtifactRefresh fires from
    // explicit user-driven error recovery (canvas 409). No benefit to
    // coalescing — each call is a distinct recovery intent.
    const { triggerArtifactRefresh } = usePreviewStore.getState();
    triggerArtifactRefresh("r1", "p1");
    triggerArtifactRefresh("r1", "p1");
    triggerArtifactRefresh("r1", "p1");
    // All three bumps land immediately, no async wait.
    expect(usePreviewStore.getState().refreshKeyByArtifact["r1/p1"]).toBe(3);
  });
});

describe("manifest persistence (reload recovery)", () => {
  beforeEach(() => {
    installStoragePolyfills();
    usePreviewStore.setState({ manifestByRun: {}, manifestFetchedAt: {}, selectedPageByRun: {} });
    sessionStorage.removeItem(STORAGE_KEYS.previewManifests);
  });

  test("setManifest stamps manifestFetchedAt with current time", () => {
    const before = Date.now();
    usePreviewStore.getState().setManifest("run-a", makeManifest(3));
    const after = Date.now();
    const ts = usePreviewStore.getState().manifestFetchedAt["run-a"];
    expect(typeof ts).toBe("number");
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after);
  });

  test("setManifest(null) clears the manifest but records timestamp", () => {
    usePreviewStore.getState().setManifest("run-b", makeManifest(2));
    expect(usePreviewStore.getState().manifestByRun["run-b"]).not.toBeNull();
    usePreviewStore.getState().setManifest("run-b", null);
    expect(usePreviewStore.getState().manifestByRun["run-b"]).toBeNull();
    expect(typeof usePreviewStore.getState().manifestFetchedAt["run-b"]).toBe("number");
  });

  test("multiple runs coexist in the manifest cache", () => {
    usePreviewStore.getState().setManifest("run-a", makeManifest(1));
    usePreviewStore.getState().setManifest("run-b", makeManifest(2));
    const state = usePreviewStore.getState();
    expect(Object.keys(state.manifestByRun).sort()).toEqual(["run-a", "run-b"]);
    expect(state.manifestByRun["run-a"]?.pages).toHaveLength(1);
    expect(state.manifestByRun["run-b"]?.pages).toHaveLength(2);
  });

  /**
   * REGRESSION (live slides bug): the canvas effect short-circuits subsequent
   * manifest fetches when `manifestByRun[runId] !== undefined`. Caching `null`
   * (returned when the first fetch raced the worker's steps INSERT) used to
   * poison the slot — the next refreshKey bump would short-circuit and the
   * slide strip never hydrated. The fix changed the gate to `!!manifest`,
   * so a `null` cache entry is treated as "retry on next refreshKey" rather
   * than "we already know the answer."
   *
   * This test pins the truthiness contract that the canvas effect relies on.
   */
  test("null manifest entries must be falsy (canvas effect short-circuits on truthy only)", () => {
    usePreviewStore.getState().setManifest("run-empty", null);
    const cached = usePreviewStore.getState().manifestByRun["run-empty"];
    // Sanity: the slot is recorded (so we know we tried) ...
    expect("run-empty" in usePreviewStore.getState().manifestByRun).toBe(true);
    // ... but the value itself is falsy, so the consumer can use a truthy
    // gate (`if (cached)`) to decide whether to refetch.
    expect(cached).toBeNull();
    expect(!!cached).toBe(false);
  });

  test("setSelectedPage is a no-op when the slug is unchanged", () => {
    const { setSelectedPage } = usePreviewStore.getState();
    setSelectedPage("run-page", "about");
    const before = usePreviewStore.getState().selectedPageByRun;
    setSelectedPage("run-page", "about");
    expect(usePreviewStore.getState().selectedPageByRun).toBe(before);
  });

  test("setSelectedPage persists the selected page slug for reload recovery", () => {
    const { setManifest, setSelectedPage } = usePreviewStore.getState();
    setManifest("run-page", makeManifest(2));
    setSelectedPage("run-page", "p2");

    const raw = sessionStorage.getItem(STORAGE_KEYS.previewManifests);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!);
    expect(parsed.state.selectedPageByRun).toEqual({ "run-page": "p2" });
  });

  test("readPersistedManifestState hydrates selected page slugs for fresh manifests", () => {
    const now = Date.now();
    sessionStorage.setItem(
      STORAGE_KEYS.previewManifests,
      JSON.stringify({
        version: 1,
        state: {
          manifestByRun: { "run-page": makeManifest(2) },
          manifestFetchedAt: { "run-page": now },
          selectedPageByRun: { "run-page": "p2" },
        },
      }),
    );

    expect(readPersistedManifestState().selectedPageByRun).toEqual({ "run-page": "p2" });
  });

  test("readPersistedManifestState drops malformed selected page values", () => {
    const now = Date.now();
    sessionStorage.setItem(
      STORAGE_KEYS.previewManifests,
      JSON.stringify({
        version: 1,
        state: {
          manifestByRun: { "run-page": makeManifest(2) },
          manifestFetchedAt: { "run-page": now },
          selectedPageByRun: { "run-page": 123 },
        },
      }),
    );

    expect(readPersistedManifestState().selectedPageByRun).toEqual({});
  });

  test("setManifest keeps manifestByRun stable when the manifest payload is equivalent", () => {
    const { setManifest } = usePreviewStore.getState();
    const first = makeManifest(2);
    const equivalent = makeManifest(2);
    setManifest("run-stable", first);
    const before = usePreviewStore.getState().manifestByRun;
    setManifest("run-stable", equivalent);
    expect(usePreviewStore.getState().manifestByRun).toBe(before);
  });
});

describe("viewport switching", () => {
  beforeEach(() => {
    usePreviewStore.setState({ viewport: "desktop", fullscreenOwner: null });
  });

  test("setViewport moves between the three supported viewports", () => {
    const { setViewport } = usePreviewStore.getState();
    setViewport("mobile");
    expect(usePreviewStore.getState().viewport).toBe("mobile");
    setViewport("tablet");
    expect(usePreviewStore.getState().viewport).toBe("tablet");
    setViewport("desktop");
    expect(usePreviewStore.getState().viewport).toBe("desktop");
  });

  test("fullscreen belongs to the page instance that opened it", () => {
    // The same chat can be on screen twice (the chat and its Preview tab); only
    // the instance that asked shows the overlay, and only it can close it.
    usePreviewStore.getState().setFullscreen("tab-preview", true);
    expect(usePreviewStore.getState().fullscreenOwner).toBe("tab-preview");
    usePreviewStore.getState().setFullscreen("tab-chat", false);
    expect(usePreviewStore.getState().fullscreenOwner).toBe("tab-preview");
    usePreviewStore.getState().setFullscreen("tab-chat", true);
    expect(usePreviewStore.getState().fullscreenOwner).toBe("tab-chat");
    usePreviewStore.getState().setFullscreen("tab-chat", false);
    expect(usePreviewStore.getState().fullscreenOwner).toBeNull();
  });
});

describe("canvas zoom bounds (MIN_ZOOM / MAX_ZOOM)", () => {
  beforeEach(() => {
    usePreviewStore.setState({ canvasX: 0, canvasY: 0, zoom: 1 });
  });

  test("MIN_ZOOM and MAX_ZOOM exports pin the contract the canvas hook depends on", () => {
    // ArtifactCanvas's shared transform contract remains 0.1-3x. A different
    // surface widening its zoom range must not leak through preview-store.
    expect(MIN_ZOOM).toBe(0.1);
    expect(MAX_ZOOM).toBe(3);
  });

  test("zoomCanvas clamps below MIN_ZOOM", () => {
    usePreviewStore.getState().zoomCanvas(0.001, 0, 0);
    expect(usePreviewStore.getState().zoom).toBe(MIN_ZOOM);
  });

  test("zoomCanvas clamps above MAX_ZOOM", () => {
    usePreviewStore.getState().zoomCanvas(99, 0, 0);
    expect(usePreviewStore.getState().zoom).toBe(MAX_ZOOM);
  });

  test("setCanvasTransform clamps zoom into the allowed range", () => {
    usePreviewStore.getState().setCanvasTransform(0, 0, 50);
    expect(usePreviewStore.getState().zoom).toBe(MAX_ZOOM);
    usePreviewStore.getState().setCanvasTransform(0, 0, -5);
    expect(usePreviewStore.getState().zoom).toBe(MIN_ZOOM);
  });

  test("zoomCanvas around a focal point shifts canvas origin to keep that point fixed", () => {
    // Starting at identity transform, zooming 2x around (100, 50) should place
    // (100, 50) in screen space at the same world point after the transform.
    usePreviewStore.getState().zoomCanvas(2, 100, 50);
    const s = usePreviewStore.getState();
    expect(s.zoom).toBe(2);
    // Focal-preservation math: nextX = focalX - (focalX - prevX) * scale = 100 - 100*2 = -100.
    expect(s.canvasX).toBe(-100);
    expect(s.canvasY).toBe(-50);
  });

  test("panCanvas is a no-op when both deltas are within epsilon", () => {
    usePreviewStore.setState({ canvasX: 5, canvasY: 7, zoom: 1 });
    const before = usePreviewStore.getState();
    usePreviewStore.getState().panCanvas(0.001, 0.001);
    // No change → zustand returns same state object (no re-render).
    expect(usePreviewStore.getState()).toBe(before);
  });

  test("panCanvas adds deltas when movement exceeds epsilon", () => {
    usePreviewStore.setState({ canvasX: 5, canvasY: 7, zoom: 1 });
    usePreviewStore.getState().panCanvas(10, -3);
    expect(usePreviewStore.getState().canvasX).toBe(15);
    expect(usePreviewStore.getState().canvasY).toBe(4);
  });

  test("resetView returns to identity transform", () => {
    usePreviewStore.setState({ canvasX: 123, canvasY: -45, zoom: 2 });
    usePreviewStore.getState().resetView();
    const s = usePreviewStore.getState();
    expect(s.canvasX).toBe(0);
    expect(s.canvasY).toBe(0);
    expect(s.zoom).toBe(1);
  });

  test("resetView is a no-op when already at identity", () => {
    usePreviewStore.setState({ canvasX: 0, canvasY: 0, zoom: 1 });
    const before = usePreviewStore.getState();
    usePreviewStore.getState().resetView();
    expect(usePreviewStore.getState()).toBe(before);
  });
});

describe("manifest-by-run isolation", () => {
  beforeEach(() => {
    usePreviewStore.setState({ manifestByRun: {}, manifestFetchedAt: {}, selectedPageByRun: {} });
    try {
      sessionStorage.removeItem(STORAGE_KEYS.previewManifests);
    } catch {
      /* node env: no sessionStorage */
    }
  });

  test("setManifest on run-a does not mutate run-b's manifest slot", () => {
    const { setManifest } = usePreviewStore.getState();
    setManifest("run-a", makeManifest(1));
    setManifest("run-b", makeManifest(3));
    setManifest("run-a", makeManifest(2)); // overwrite run-a
    const state = usePreviewStore.getState();
    expect(state.manifestByRun["run-a"]?.pages).toHaveLength(2);
    expect(state.manifestByRun["run-b"]?.pages).toHaveLength(3);
  });

  test("setSelectedPage per run does not cross-contaminate other runs", () => {
    const { setSelectedPage } = usePreviewStore.getState();
    setSelectedPage("run-a", "home");
    setSelectedPage("run-b", "pricing");
    const state = usePreviewStore.getState();
    expect(state.selectedPageByRun["run-a"]).toBe("home");
    expect(state.selectedPageByRun["run-b"]).toBe("pricing");
  });

  test("setSelectedPage(null) clears only the targeted run's selection", () => {
    const { setSelectedPage } = usePreviewStore.getState();
    setSelectedPage("run-a", "home");
    setSelectedPage("run-b", "pricing");
    setSelectedPage("run-a", null);
    const state = usePreviewStore.getState();
    expect(state.selectedPageByRun["run-a"]).toBeNull();
    expect(state.selectedPageByRun["run-b"]).toBe("pricing");
  });

  test("manifestFetchedAt timestamps are tracked per run independently", async () => {
    usePreviewStore.getState().setManifest("run-a", makeManifest(1));
    // Ensure a measurable time gap so run-b's timestamp is strictly later.
    await new Promise((r) => setTimeout(r, 5));
    usePreviewStore.getState().setManifest("run-b", makeManifest(1));
    const state = usePreviewStore.getState();
    expect(state.manifestFetchedAt["run-a"]).toBeLessThan(state.manifestFetchedAt["run-b"] ?? 0);
  });
});
