import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { MAX_ZOOM, MIN_ZOOM, usePreviewStore } from "@/stores/preview-store";

/**
 * Throttle period (ms) for the imperative transform ref → zustand store sync.
 *
 * INVARIANT: the wheel/pan handlers update `transformRef` imperatively and call
 * `applyTransform()` every tick for a jank-free 60 fps canvas. The zustand store
 * (consumed by DotGrid, ZoomIndicator, etc.) only needs to stay eventually
 * consistent — syncing on every wheel event caused ~120 React re-renders/sec
 * on trackpad pinch-zoom. Keep this ≥60ms; do not drop below without FPS measurement.
 */
export const TRANSFORM_STORE_SYNC_MS = 120;

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}

interface UseCanvasTransformOptions {
  containerRef: RefObject<HTMLDivElement | null>;
  surfaceRef: RefObject<HTMLDivElement | null>;
  /** If true, left clicks fall through to CommentOverlay instead of starting a pan. */
  isCommentMode: boolean;
  /**
   * Defaults to the shared ArtifactCanvas preview store so ZoomIndicator,
   * comments, and artifact-session persistence keep working. ProjectCanvas
   * opts out because its spatial canvas must not inherit artifact-preview
   * transforms when users switch Canvas/List/Preview modes.
   */
  syncPreviewStore?: boolean;
  initialTransform?: { x: number; y: number; zoom: number };
  onTransformChange?: (transform: { x: number; y: number; zoom: number }) => void;
  /** Called once when the user starts interacting with the canvas (wheel/pointer-down)
   *  — used to cancel any pending "align-on-task-change" scroll reset. */
  onUserInteract?: () => void;
}

interface UseCanvasTransformResult {
  transformRef: React.MutableRefObject<{ x: number; y: number; zoom: number }>;
  applyTransform: () => void;
  handlePointerDown: (e: React.PointerEvent) => void;
  handlePointerMove: (e: React.PointerEvent) => void;
  handlePointerUp: (e: React.PointerEvent) => void;
  handleDoubleClick: () => void;
}

/**
 * Owns zoom/pan state for the infinity canvas.
 *
 * - Keeps authoritative transform in a ref (60 fps updates never hit React).
 * - Publishes to the preview-store on a throttle (`TRANSFORM_STORE_SYNC_MS`) so
 *   downstream consumers (DotGrid, ZoomIndicator) see eventual consistency.
 * - Subscribes back to store changes (ZoomIndicator clicks, resetView) without
 *   subscribing the host component to every transform update.
 * - Installs a non-passive wheel listener (`passive: false`) so we can call
 *   `preventDefault()` on pinch / scroll-to-zoom gestures.
 */
export function useCanvasTransform({
  containerRef,
  surfaceRef,
  isCommentMode,
  syncPreviewStore = true,
  initialTransform,
  onTransformChange,
  onUserInteract,
}: UseCanvasTransformOptions): UseCanvasTransformResult {
  const initialCanvasTransformRef = useRef(usePreviewStore.getState());
  const initialTransformRef = useRef(
    syncPreviewStore
      ? {
          x: initialCanvasTransformRef.current.canvasX,
          y: initialCanvasTransformRef.current.canvasY,
          zoom: initialCanvasTransformRef.current.zoom,
        }
      : (initialTransform ?? { x: 0, y: 0, zoom: 1 }),
  );
  const transformRef = useRef({
    x: initialTransformRef.current.x,
    y: initialTransformRef.current.y,
    zoom: initialTransformRef.current.zoom,
  });

  const lastAppliedTransformRef = useRef<string | null>(null);
  const lastAppliedSurfaceRef = useRef<HTMLDivElement | null>(null);
  const pendingCommitRef = useRef<number | null>(null);
  const lastStoreCommitAtRef = useRef(0);
  const wheelFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wheelRectRef = useRef<DOMRect | null>(null);
  const isPanning = useRef(false);
  const lastPointer = useRef({ x: 0, y: 0 });

  const applyTransform = useCallback(() => {
    const el = surfaceRef.current;
    if (!el) return;
    if (el !== lastAppliedSurfaceRef.current) {
      lastAppliedSurfaceRef.current = el;
      lastAppliedTransformRef.current = null;
    }
    const { x, y, zoom } = transformRef.current;
    const nextTransform = `translate(${x}px, ${y}px) scale(${zoom})`;
    if (nextTransform === lastAppliedTransformRef.current) return;
    lastAppliedTransformRef.current = nextTransform;
    el.style.transform = nextTransform;
  }, [surfaceRef]);

  // rAF-batch the store commit so wheel events fired at ~120Hz (trackpad)
  // don't trigger 120 React re-renders per second. The imperative
  // applyTransform() already repaints the canvas every wheel tick — the store
  // only needs to stay eventually consistent for the DotGrid + ZoomIndicator
  // subscribers. This is the main fix for zoom-lag feedback from the user.
  const flushTransformToStore = useCallback(() => {
    const { x, y, zoom } = transformRef.current;
    lastStoreCommitAtRef.current = performance.now();
    if (syncPreviewStore) {
      usePreviewStore.getState().setCanvasTransform(x, y, zoom);
    }
    onTransformChange?.({ x, y, zoom });
  }, [onTransformChange, syncPreviewStore]);

  const commitToStore = useCallback(
    (mode: "throttled" | "flush" = "throttled") => {
      if (mode === "flush") {
        if (pendingCommitRef.current !== null) {
          cancelAnimationFrame(pendingCommitRef.current);
          pendingCommitRef.current = null;
        }
        flushTransformToStore();
        return;
      }
      if (pendingCommitRef.current !== null) return;
      pendingCommitRef.current = requestAnimationFrame(() => {
        pendingCommitRef.current = null;
        const now = performance.now();
        if (now - lastStoreCommitAtRef.current < TRANSFORM_STORE_SYNC_MS) return;
        flushTransformToStore();
      });
    },
    [flushTransformToStore],
  );

  // Sync from store changes (e.g., ZoomIndicator clicks, resetView) without
  // subscribing the entire canvas component to transform updates.
  useLayoutEffect(() => {
    applyTransform();
    if (!syncPreviewStore) return undefined;
    return usePreviewStore.subscribe((state) => {
      const current = transformRef.current;
      if (
        Math.abs(current.x - state.canvasX) <= 0.01 &&
        Math.abs(current.y - state.canvasY) <= 0.01 &&
        Math.abs(current.zoom - state.zoom) <= 0.001
      ) {
        return;
      }
      transformRef.current = { x: state.canvasX, y: state.canvasY, zoom: state.zoom };
      applyTransform();
    });
  }, [applyTransform, syncPreviewStore]);

  /* ── Wheel handler (passive: false for preventDefault) ── */
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    function handleWheel(e: WheelEvent) {
      onUserInteract?.();

      // Let scrollable overlays (loading panel, etc.) handle their own scroll
      const target = e.target as HTMLElement | null;
      if (target?.closest(".overflow-y-auto")) return;

      e.preventDefault();

      const t = transformRef.current;
      const el = containerRef.current;
      if (!el) return;
      const rect = wheelRectRef.current ?? el.getBoundingClientRect();
      if (!rect) return;
      wheelRectRef.current = rect;
      const focalX = e.clientX - rect.left;
      const focalY = e.clientY - rect.top;

      if (e.ctrlKey || e.metaKey) {
        // Pinch zoom on trackpad (sends ctrlKey + deltaY)
        const zoomFactor = 1 - e.deltaY * 0.01;
        const newZoom = clamp(t.zoom * zoomFactor, MIN_ZOOM, MAX_ZOOM);

        const scale = newZoom / t.zoom;
        t.x = focalX - (focalX - t.x) * scale;
        t.y = focalY - (focalY - t.y) * scale;
        t.zoom = newZoom;
      } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        // Horizontal scroll — pan horizontally
        t.x -= e.deltaX;
      } else {
        // Vertical scroll → ZOOM (not pan)
        const zoomFactor = 1 - e.deltaY * 0.003;
        const newZoom = clamp(t.zoom * zoomFactor, MIN_ZOOM, MAX_ZOOM);

        const scale = newZoom / t.zoom;
        t.x = focalX - (focalX - t.x) * scale;
        t.y = focalY - (focalY - t.y) * scale;
        t.zoom = newZoom;
      }

      applyTransform();
      commitToStore();
      if (wheelFlushTimerRef.current) clearTimeout(wheelFlushTimerRef.current);
      wheelFlushTimerRef.current = setTimeout(() => {
        wheelFlushTimerRef.current = null;
        wheelRectRef.current = null;
        commitToStore("flush");
      }, TRANSFORM_STORE_SYNC_MS);
    }

    container.addEventListener("wheel", handleWheel, { passive: false });
    return () => container.removeEventListener("wheel", handleWheel);
  }, [commitToStore, applyTransform, containerRef, onUserInteract]);

  /* ── Pointer handlers for drag-to-pan ── */
  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      onUserInteract?.();

      // In comment mode, let left clicks pass through to CommentOverlay
      if (isCommentMode && e.button === 0) return;

      // Left click (button 0) or middle click (button 1) — start panning
      if (e.button === 0 || e.button === 1) {
        e.preventDefault();
        isPanning.current = true;
        containerRef.current?.style.setProperty("cursor", "grabbing");
        lastPointer.current = { x: e.clientX, y: e.clientY };
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
      }
    },
    [isCommentMode, containerRef, onUserInteract],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (!isPanning.current) return;
      const dx = e.clientX - lastPointer.current.x;
      const dy = e.clientY - lastPointer.current.y;
      lastPointer.current = { x: e.clientX, y: e.clientY };

      const t = transformRef.current;
      t.x += dx;
      t.y += dy;
      applyTransform();
      commitToStore();
    },
    [commitToStore, applyTransform],
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent) => {
      if (isPanning.current) {
        isPanning.current = false;
        containerRef.current?.style.removeProperty("cursor");
        (e.target as HTMLElement).releasePointerCapture(e.pointerId);
        commitToStore("flush");
      }
    },
    [commitToStore, containerRef],
  );

  useEffect(
    () => () => {
      if (pendingCommitRef.current !== null) cancelAnimationFrame(pendingCommitRef.current);
      if (wheelFlushTimerRef.current) clearTimeout(wheelFlushTimerRef.current);
    },
    [],
  );

  const handleDoubleClick = useCallback(() => {
    onUserInteract?.();
    transformRef.current = { x: 0, y: 0, zoom: 1 };
    applyTransform();
    commitToStore("flush");
  }, [commitToStore, applyTransform, onUserInteract]);

  return {
    transformRef,
    applyTransform,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handleDoubleClick,
  };
}
