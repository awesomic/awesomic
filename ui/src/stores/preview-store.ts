import { create } from "zustand";
import type { SiteManifest } from "@/lib/artifact-manifest-types";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";
import {
  areManifestsEquivalent,
  readPersistedManifestState,
  writePersistedManifestState,
} from "./manifest-persistence";

export type Viewport = "desktop" | "tablet" | "mobile";
/** Which mounted HTML preview a scale belongs to: the split pane or the fullscreen overlay. */
export type PreviewSurface = "split" | "fullscreen";

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}

interface PreviewState {
  viewport: Viewport;
  /**
   * The page instance showing the fullscreen preview (its tab id), or null.
   * The same chat can be mounted in two panes at once, so a bare flag would
   * open the overlay in both.
   */
  fullscreenOwner: string | null;
  /** Global iframe reload signal — used by SSE artifact events, error retry,
   *  and anywhere a broad "every iframe refetch" is the right semantic. */
  refreshKey: number;
  /** Per-artifact iframe reload signal, keyed by `${runId}/${phase}`. Used by
   *  the canvas reorder commit path for 409 recovery — we want to reload
   *  ONLY the affected artboard, not every iframe mounted in multi-page. */
  refreshKeyByArtifact: Record<string, number>;

  // Canvas transform state
  canvasX: number;
  canvasY: number;
  zoom: number;

  /** Multi-page: per-run slug selection + cached manifest. */
  selectedPageByRun: Record<string, string | null>;
  manifestByRun: Record<string, SiteManifest | null>;
  /** When each manifestByRun entry was written (ms since epoch). Drives stale-TTL eviction. */
  manifestFetchedAt: Record<string, number>;

  /** Current HTML preview scale per surface, for the "57%" next to the device switch; absent = not scaled HTML. */
  previewScaleBySurface: Partial<Record<PreviewSurface, number>>;

  setViewport: (v: Viewport) => void;
  setPreviewScale: (surface: PreviewSurface, scale: number | null) => void;
  /** Opens fullscreen for `owner`, or closes it if `owner` holds it. */
  setFullscreen: (owner: string, value: boolean) => void;
  triggerRefresh: () => void;
  /** Reload exactly one artboard (the iframe rendering `runId`/`phase`)
   *  without disturbing sibling artboards in multi-page / variant layouts. */
  triggerArtifactRefresh: (runId: string, phase: string) => void;

  panCanvas: (dx: number, dy: number) => void;
  zoomCanvas: (newZoom: number, focalX: number, focalY: number) => void;
  setCanvasTransform: (x: number, y: number, zoom: number) => void;
  resetView: () => void;

  /** Set the selected page slug for a run. Pass null to clear (revisions target all pages). */
  setSelectedPage: (runId: string, slug: string | null) => void;
  setManifest: (runId: string, manifest: SiteManifest | null) => void;
}

// ArtifactCanvas zoom contract. ProjectCanvas does not use this store's
// transform state, so widening these bounds for another surface leaks new
// semantics into the existing artifact viewer. Keep the legacy 0.1-3x
// range here unless ArtifactCanvas itself changes.
export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 3;
const CANVAS_EPSILON = 0.01;

// Debounce window for `triggerRefresh`. SSE fires one artifact event per phase
// completion; a 20-slide presentation burst can emit 20 events in <50ms. Without
// coalescing, every event bumps `refreshKey` → every iframe re-fetches with a
// new `?v=N` → localhost locks up under the asset storm. 300ms batches an
// entire burst into a single `refreshKey` increment while still feeling snappy.
const TRIGGER_REFRESH_DEBOUNCE_MS = 300;
let triggerRefreshTimer: ReturnType<typeof setTimeout> | null = null;

// `refreshKeyByArtifact` grows by one entry per unique (runId, phase) that
// experiences a 409 recovery. At typical session scale (<50 artboards × a few
// conflicts each) this stays well under 100 entries — negligible memory. We
// deliberately do NOT self-cap the record: a previous implementation that
// pruned at 100 entries turned out to interact badly with IframeView's
// prev-ref comparison (see that file's `artifactRefreshKey` selector), so the
// simpler "let it grow, accept O(session) unbounded at trivial scale" is the
// correct trade. If a future session regularly pushes past ~10k entries, add
// a cleanup hook on task-change in `ArtifactCanvas` (not here — this store
// would have to reach out to task-store to know when it's safe to prune).

const persistedState = readPersistedManifestState();

export const artifactKey = (runId: string, phase: string): string => `${runId}/${phase}`;

export const usePreviewStore = create<PreviewState>()((set) => ({
  viewport: "desktop",
  fullscreenOwner: null,
  refreshKey: 0,
  refreshKeyByArtifact: {},

  canvasX: 0,
  canvasY: 0,
  zoom: 1,

  selectedPageByRun: persistedState.selectedPageByRun,
  manifestByRun: persistedState.manifestByRun,
  manifestFetchedAt: persistedState.manifestFetchedAt,

  previewScaleBySurface: {},

  setViewport: (viewport) => set({ viewport }),
  setPreviewScale: (surface, scale) =>
    set((s) => {
      if ((s.previewScaleBySurface[surface] ?? null) === scale) return s;
      const next = { ...s.previewScaleBySurface };
      if (scale === null) delete next[surface];
      else next[surface] = scale;
      return { previewScaleBySurface: next };
    }),
  setFullscreen: (owner, value) =>
    set((s) => {
      if (value) return s.fullscreenOwner === owner ? s : { fullscreenOwner: owner };
      return s.fullscreenOwner === owner ? { fullscreenOwner: null } : s;
    }),
  triggerRefresh: () => {
    if (triggerRefreshTimer) clearTimeout(triggerRefreshTimer);
    triggerRefreshTimer = setTimeout(() => {
      triggerRefreshTimer = null;
      set((s) => ({ refreshKey: s.refreshKey + 1 }));
    }, TRIGGER_REFRESH_DEBOUNCE_MS);
  },
  triggerArtifactRefresh: (runId, phase) => {
    // Synchronous — unlike global triggerRefresh, per-artifact refresh is
    // triggered by explicit user actions (canvas 409 recovery), not SSE
    // burst events that would benefit from debouncing.
    const k = artifactKey(runId, phase);
    set((s) => ({
      refreshKeyByArtifact: {
        ...s.refreshKeyByArtifact,
        [k]: (s.refreshKeyByArtifact[k] ?? 0) + 1,
      },
    }));
  },

  panCanvas: (dx, dy) =>
    set((s) => {
      if (Math.abs(dx) <= CANVAS_EPSILON && Math.abs(dy) <= CANVAS_EPSILON) return s;
      return { canvasX: s.canvasX + dx, canvasY: s.canvasY + dy };
    }),

  zoomCanvas: (newZoom, focalX, focalY) =>
    set((s) => {
      const clamped = clamp(newZoom, MIN_ZOOM, MAX_ZOOM);
      const scale = clamped / s.zoom;
      const nextX = focalX - (focalX - s.canvasX) * scale;
      const nextY = focalY - (focalY - s.canvasY) * scale;
      if (
        Math.abs(s.zoom - clamped) <= CANVAS_EPSILON &&
        Math.abs(s.canvasX - nextX) <= CANVAS_EPSILON &&
        Math.abs(s.canvasY - nextY) <= CANVAS_EPSILON
      ) {
        return s;
      }
      return {
        zoom: clamped,
        canvasX: nextX,
        canvasY: nextY,
      };
    }),

  setCanvasTransform: (x, y, zoom) =>
    set((s) => {
      const clampedZoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
      if (
        Math.abs(s.canvasX - x) <= CANVAS_EPSILON &&
        Math.abs(s.canvasY - y) <= CANVAS_EPSILON &&
        Math.abs(s.zoom - clampedZoom) <= CANVAS_EPSILON
      ) {
        return s;
      }
      return { canvasX: x, canvasY: y, zoom: clampedZoom };
    }),

  resetView: () =>
    set((s) => {
      if (
        Math.abs(s.canvasX) <= CANVAS_EPSILON &&
        Math.abs(s.canvasY) <= CANVAS_EPSILON &&
        Math.abs(s.zoom - 1) <= CANVAS_EPSILON
      ) {
        return s;
      }
      return { canvasX: 0, canvasY: 0, zoom: 1 };
    }),

  setSelectedPage: (runId, slug) =>
    set((s) => {
      if ((s.selectedPageByRun[runId] ?? null) === slug) return s;
      const nextSelectedPageByRun = { ...s.selectedPageByRun, [runId]: slug };
      writePersistedManifestState({
        manifestByRun: s.manifestByRun,
        manifestFetchedAt: s.manifestFetchedAt,
        selectedPageByRun: nextSelectedPageByRun,
      });
      return { selectedPageByRun: nextSelectedPageByRun };
    }),

  setManifest: (runId, manifest) =>
    set((s) => {
      const hasPersistedSlot = Object.hasOwn(s.manifestByRun, runId);
      const nextManifestFetchedAt = { ...s.manifestFetchedAt, [runId]: Date.now() };
      if (hasPersistedSlot && areManifestsEquivalent(s.manifestByRun[runId] ?? null, manifest)) {
        writePersistedManifestState({
          manifestByRun: s.manifestByRun,
          manifestFetchedAt: nextManifestFetchedAt,
          selectedPageByRun: s.selectedPageByRun,
        });
        return { manifestFetchedAt: nextManifestFetchedAt };
      }

      const nextManifestByRun = { ...s.manifestByRun, [runId]: manifest };
      writePersistedManifestState({
        manifestByRun: nextManifestByRun,
        manifestFetchedAt: nextManifestFetchedAt,
        selectedPageByRun: s.selectedPageByRun,
      });
      return {
        manifestByRun: nextManifestByRun,
        manifestFetchedAt: nextManifestFetchedAt,
      };
    }),
}));

registerAuthenticatedStateReset("preview-store", () => {
  if (triggerRefreshTimer) clearTimeout(triggerRefreshTimer);
  triggerRefreshTimer = null;
  usePreviewStore.setState({
    refreshKeyByArtifact: {},
    selectedPageByRun: {},
    manifestByRun: {},
    manifestFetchedAt: {},
  });
});
