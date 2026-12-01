/**
 * Logic-only tests for `useCanvasTransform`. The hook owns imperative DOM +
 * react refs + a zustand subscription, so rendering it in isolation would
 * require a full DOM harness. Instead we lock down the load-bearing math and
 * the rAF-throttled commit pattern it depends on — the same approach
 * `use-debounce.test.ts` takes for `useDebouncedCallback`.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

// Inlined from `../use-canvas-transform` and `../../stores/preview-store`. The
// hook module transitively imports zustand + DOM-bound code; static-importing
// it here breaks `bun test` resolution (see AGENTS.md § Conditional gotchas — `@/*`
// alias + static import cascade). The constants below are a load-bearing
// mirror — if they drift, the tests below start silently passing stale math.
const TRANSFORM_STORE_SYNC_MS = 120;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 3;

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}

/** Mirror of the wheel handler's zoom-around-cursor math. */
function zoomAroundFocal(
  t: { x: number; y: number; zoom: number },
  focalX: number,
  focalY: number,
  zoomFactor: number,
) {
  const newZoom = clamp(t.zoom * zoomFactor, MIN_ZOOM, MAX_ZOOM);
  const scale = newZoom / t.zoom;
  return {
    x: focalX - (focalX - t.x) * scale,
    y: focalY - (focalY - t.y) * scale,
    zoom: newZoom,
  };
}

function flushTransformTarget(
  transform: { x: number; y: number; zoom: number },
  options: {
    syncPreviewStore: boolean;
    setPreviewStore: (transform: { x: number; y: number; zoom: number }) => void;
    onTransformChange?: (transform: { x: number; y: number; zoom: number }) => void;
  },
) {
  if (options.syncPreviewStore) options.setPreviewStore(transform);
  options.onTransformChange?.(transform);
}

describe("TRANSFORM_STORE_SYNC_MS", () => {
  it("stays at or above 60ms (see hook INVARIANT comment)", () => {
    expect(TRANSFORM_STORE_SYNC_MS).toBeGreaterThanOrEqual(60);
  });
});

describe("zoom math", () => {
  it("clamps zoom to MAX_ZOOM when zooming in past the ceiling", () => {
    const next = zoomAroundFocal({ x: 0, y: 0, zoom: 2.5 }, 100, 100, 2);
    expect(next.zoom).toBe(MAX_ZOOM);
  });

  it("clamps zoom to MIN_ZOOM when zooming out past the floor", () => {
    const next = zoomAroundFocal({ x: 0, y: 0, zoom: 0.2 }, 100, 100, 0.1);
    expect(next.zoom).toBe(MIN_ZOOM);
  });

  it("keeps the focal screen point fixed across a zoom step", () => {
    // Invariant: the pixel under the cursor before zoom should still be under
    // the cursor after zoom. That's the whole point of zoom-around-focal.
    const start = { x: 50, y: 30, zoom: 1 };
    const focalX = 200;
    const focalY = 150;
    // World coords of the focal point before zoom.
    const worldBefore = {
      x: (focalX - start.x) / start.zoom,
      y: (focalY - start.y) / start.zoom,
    };
    const next = zoomAroundFocal(start, focalX, focalY, 1.5);
    // World coords of the focal point after zoom should match.
    const worldAfter = {
      x: (focalX - next.x) / next.zoom,
      y: (focalY - next.y) / next.zoom,
    };
    expect(worldAfter.x).toBeCloseTo(worldBefore.x, 5);
    expect(worldAfter.y).toBeCloseTo(worldBefore.y, 5);
  });

  it("leaves transform unchanged when zoom would clamp to the same bound", () => {
    const start = { x: 10, y: 20, zoom: MAX_ZOOM };
    const next = zoomAroundFocal(start, 100, 100, 2);
    // newZoom clamps back to MAX_ZOOM → scale = 1 → pan unchanged.
    expect(next.zoom).toBe(MAX_ZOOM);
    expect(next.x).toBeCloseTo(start.x, 5);
    expect(next.y).toBeCloseTo(start.y, 5);
  });
});

describe("transform sink routing", () => {
  it("keeps local project-canvas transforms out of the shared preview store", () => {
    const setPreviewStore = mock(() => {});
    const onTransformChange = mock(() => {});

    flushTransformTarget({ x: 12, y: 24, zoom: 0.75 }, { syncPreviewStore: false, setPreviewStore, onTransformChange });

    expect(setPreviewStore).not.toHaveBeenCalled();
    expect(onTransformChange).toHaveBeenCalledWith({ x: 12, y: 24, zoom: 0.75 });
  });

  it("keeps ArtifactCanvas transforms wired to the shared preview store", () => {
    const setPreviewStore = mock(() => {});

    flushTransformTarget({ x: 2, y: 4, zoom: 1.5 }, { syncPreviewStore: true, setPreviewStore });

    expect(setPreviewStore).toHaveBeenCalledWith({ x: 2, y: 4, zoom: 1.5 });
  });
});

describe("rAF-throttled store commit pattern", () => {
  // Mirrors commitToStore("throttled"): coalesces multiple calls in the same
  // animation frame into one flush, and drops the flush if it fires within
  // TRANSFORM_STORE_SYNC_MS of the previous one.
  let now = 0;
  let rafQueue: Array<() => void> = [];
  let originalRaf: typeof requestAnimationFrame;
  let originalCancelRaf: typeof cancelAnimationFrame;
  let originalPerfNow: typeof performance.now;

  beforeEach(() => {
    now = 0;
    rafQueue = [];
    originalRaf = globalThis.requestAnimationFrame;
    originalCancelRaf = globalThis.cancelAnimationFrame;
    originalPerfNow = performance.now;
    let nextRafId = 1;
    const rafIds = new Map<number, () => void>();
    globalThis.requestAnimationFrame = ((cb: () => void) => {
      const id = nextRafId++;
      rafIds.set(id, cb);
      rafQueue.push(() => {
        if (rafIds.delete(id)) cb();
      });
      return id;
    }) as unknown as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      rafIds.delete(id);
    }) as unknown as typeof cancelAnimationFrame;
    performance.now = () => now;
  });

  afterEach(() => {
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancelRaf;
    performance.now = originalPerfNow;
  });

  const flushRaf = () => {
    const q = rafQueue;
    rafQueue = [];
    for (const run of q) run();
  };

  /** Pure copy of the hook's `commitToStore` closure. */
  const makeCommit = (flush: () => void) => {
    let pending: number | null = null;
    let lastAt = 0;
    return (mode: "throttled" | "flush" = "throttled") => {
      if (mode === "flush") {
        if (pending !== null) {
          cancelAnimationFrame(pending);
          pending = null;
        }
        lastAt = performance.now();
        flush();
        return;
      }
      if (pending !== null) return;
      pending = requestAnimationFrame(() => {
        pending = null;
        const at = performance.now();
        if (at - lastAt < TRANSFORM_STORE_SYNC_MS) return;
        lastAt = at;
        flush();
      });
    };
  };

  it("coalesces N rapid throttled calls into one rAF tick", () => {
    const flush = mock(() => {});
    const commit = makeCommit(flush);
    now = 1000; // past the initial window
    commit();
    commit();
    commit();
    commit();
    expect(flush).toHaveBeenCalledTimes(0);
    flushRaf();
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("drops throttled flushes inside the sync window but honours 'flush' mode", () => {
    const flush = mock(() => {});
    const commit = makeCommit(flush);
    now = 1000;
    commit("flush");
    expect(flush).toHaveBeenCalledTimes(1);

    // Immediately queue a throttled commit; rAF fires but the window guard
    // should keep us at 1 call.
    now = 1000 + TRANSFORM_STORE_SYNC_MS - 10;
    commit();
    flushRaf();
    expect(flush).toHaveBeenCalledTimes(1);

    // Force-flush always wins.
    commit("flush");
    expect(flush).toHaveBeenCalledTimes(2);
  });

  it("allows a throttled commit after the window elapses", () => {
    const flush = mock(() => {});
    const commit = makeCommit(flush);
    now = 1000;
    commit("flush");
    expect(flush).toHaveBeenCalledTimes(1);
    now = 1000 + TRANSFORM_STORE_SYNC_MS + 1;
    commit();
    flushRaf();
    expect(flush).toHaveBeenCalledTimes(2);
  });
});
