import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { CanvasItemKind } from "@/api/canvas";

/**
 * Pointer-driven drag for canvas tiles (T2.5). One drag at a time —
 * picking up a second tile mid-drag is rare on a real surface; if it
 * matters later, swap to a Map keyed by `pointerId`.
 *
 * Optimistic semantics:
 *   1. On `pointerDown(kind, itemId, e)` we capture the pointer and the
 *      origin coords; `dragOffset` flips to a non-null `{kind, itemId, dx, dy}`.
 *      Consumers translate the matching tile by `(dx, dy)` for instant feedback.
 *   2. On `pointermove` (window-level) we update `dragOffset.dx/dy`.
 *   3. On `pointerup` we fire `onCommit(kind, itemId, dx, dy, dropPoint)` once and
 *      reset `dragOffset` to null. The caller is responsible for the
 *      coordinate-space transform back to canvas units (the hook reports
 *      raw client-space deltas + the raw client-space cursor).
 *
 * RELATIVE imports per AGENTS.md § Conditional gotchas (this hook is statically imported
 * by ProjectCanvas, which itself sits behind no zustand boundary).
 */

export interface CanvasDragOffset {
  itemKind: CanvasItemKind;
  itemId: string;
  dx: number;
  dy: number;
  clientX: number;
  clientY: number;
}

export interface CanvasDropPoint {
  clientX: number;
  clientY: number;
}

export interface UseCanvasDragArgs {
  /** Called once on `pointerup` with the final delta. */
  onCommit: (kind: CanvasItemKind, itemId: string, dx: number, dy: number, dropPoint: CanvasDropPoint) => void;
  /** Drags below this threshold (Manhattan distance) skip the commit — treats them as clicks. */
  clickThresholdPx?: number;
}

export interface UseCanvasDragResult {
  dragOffset: CanvasDragOffset | null;
  /** Returns true when this specific tile is currently being dragged. */
  isDragging: (kind: CanvasItemKind, itemId: string) => boolean;
  /** Consumes the synthetic click that browsers emit after a completed drag. */
  consumeDragClick: (kind: CanvasItemKind, itemId: string) => boolean;
  beginDrag: (kind: CanvasItemKind, itemId: string, e: React.PointerEvent) => void;
}

export const DEFAULT_CLICK_THRESHOLD = 4;

/**
 * Pure helper: did the pointer travel far enough to count as a drag?
 * Exported separately so the threshold rule has a unit test even though
 * the hook itself runs against the DOM (UI has no jsdom/happy-dom — see
 * AGENTS.md § Local commands and safety codebase notes).
 */
export function isDragMovement(dx: number, dy: number, threshold: number = DEFAULT_CLICK_THRESHOLD): boolean {
  return Math.abs(dx) + Math.abs(dy) >= threshold;
}

export interface CanvasDragClickSuppression {
  itemKind: CanvasItemKind;
  itemId: string;
}

export function matchesDragClickSuppression(
  suppression: CanvasDragClickSuppression | null,
  kind: CanvasItemKind,
  itemId: string,
): boolean {
  return suppression !== null && suppression.itemKind === kind && suppression.itemId === itemId;
}

export function useCanvasDrag({
  onCommit,
  clickThresholdPx = DEFAULT_CLICK_THRESHOLD,
}: UseCanvasDragArgs): UseCanvasDragResult {
  const [dragOffset, setDragOffset] = useState<CanvasDragOffset | null>(null);
  const suppressClickRef = useRef<CanvasDragClickSuppression | null>(null);
  const stateRef = useRef<{
    kind: CanvasItemKind;
    itemId: string;
    pointerId: number;
    startX: number;
    startY: number;
    target: HTMLElement | null;
  } | null>(null);

  const reset = useCallback(() => {
    const st = stateRef.current;
    if (st?.target?.releasePointerCapture && st.target.hasPointerCapture(st.pointerId)) {
      try {
        st.target.releasePointerCapture(st.pointerId);
      } catch {
        // ignore — pointer may already be released by the browser
      }
    }
    stateRef.current = null;
    setDragOffset(null);
  }, []);

  useEffect(() => {
    // Coalesce pointer events to one-per-frame via rAF. Raw pointermove
    // can fire at 120Hz on modern trackpads; at 700+ LOC of downstream
    // reconciliation per update, state changes at that rate feel like
    // jumping. One state update per animation frame = monotone 60fps
    // drag on any pointer device.
    let frame: number | null = null;
    let pending: CanvasDragOffset | null = null;
    function flush() {
      frame = null;
      // flushSync forces React to render within this rAF callback so the
      // transform is painted in the same frame as the pointer position.
      // Without it, React 18 automatic batching defers the render to the
      // next scheduler slot, causing the tile to lag or appear frozen.
      if (pending) flushSync(() => setDragOffset(pending));
    }
    function onMove(e: PointerEvent) {
      const st = stateRef.current;
      if (!st || st.pointerId !== e.pointerId) return;
      pending = {
        itemKind: st.kind,
        itemId: st.itemId,
        dx: e.clientX - st.startX,
        dy: e.clientY - st.startY,
        clientX: e.clientX,
        clientY: e.clientY,
      };
      if (frame === null) frame = requestAnimationFrame(flush);
    }
    function onUp(e: PointerEvent) {
      const st = stateRef.current;
      if (!st || st.pointerId !== e.pointerId) return;
      if (frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
        pending = null;
      }
      const dx = e.clientX - st.startX;
      const dy = e.clientY - st.startY;
      const moved = isDragMovement(dx, dy, clickThresholdPx);
      const { kind, itemId } = st;
      // Release-jitter is prevented at the consumer: the onCommit callback
      // (see ProjectCanvas `applyOptimisticMove`) updates the tile's
      // resting position synchronously, so when `reset()` clears the
      // dragOffset the tile is already at its new target position.
      reset();
      if (moved) {
        suppressClickRef.current = { itemKind: kind, itemId };
        onCommit(kind, itemId, dx, dy, { clientX: e.clientX, clientY: e.clientY });
      }
    }
    function onCancel(e: PointerEvent) {
      const st = stateRef.current;
      if (!st || st.pointerId !== e.pointerId) return;
      if (frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
        pending = null;
      }
      reset();
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  }, [onCommit, clickThresholdPx, reset]);

  const beginDrag = useCallback((kind: CanvasItemKind, itemId: string, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const target = e.currentTarget as HTMLElement;
    stateRef.current = {
      kind,
      itemId,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      target,
    };
    if (target.setPointerCapture) {
      try {
        target.setPointerCapture(e.pointerId);
      } catch {
        // ignore — pointer-capture is best-effort
      }
    }
    // Set initial offset so isDragging() returns true immediately on pointerdown,
    // not only after the first pointermove (prevents 1-frame delay in drag styles).
    setDragOffset({ itemKind: kind, itemId, dx: 0, dy: 0, clientX: e.clientX, clientY: e.clientY });
  }, []);

  const isDragging = useCallback(
    (kind: CanvasItemKind, itemId: string) =>
      dragOffset !== null && dragOffset.itemKind === kind && dragOffset.itemId === itemId,
    [dragOffset],
  );

  const consumeDragClick = useCallback((kind: CanvasItemKind, itemId: string) => {
    if (!matchesDragClickSuppression(suppressClickRef.current, kind, itemId)) return false;
    suppressClickRef.current = null;
    return true;
  }, []);

  return { dragOffset, isDragging, consumeDragClick, beginDrag };
}
