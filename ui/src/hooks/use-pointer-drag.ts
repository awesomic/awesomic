import { useCallback, useEffect, useRef } from "react";

/**
 * Pointer-Events-based drag implementation that works on mouse, touch, and
 * pen. Replaces HTML5 `draggable` for section reorder because HTML5 DnD
 * doesn't fire on touch devices — meaning the feature was desktop-only.
 *
 * Lifecycle:
 *   pointerdown on handle → remember the gesture, listen for Escape
 *   first pointermove beyond THRESHOLD px → capture pointer, "drag begins" → onStart(index)
 *   subsequent pointermove → elementFromPoint() to find drop zone →
 *                             onOver(targetIndex)
 *   pointerup → if dragging, onDrop(targetIndex or currentIndex)
 *               → always call onEnd
 *   pointercancel, Escape, or a mouse release that never arrived → onEnd(null), no drop
 *
 * THRESHOLD prevents a click-on-handle from being interpreted as a
 * zero-distance drag (which would otherwise commit a no-op reorder and
 * trigger a server round-trip).
 *
 * The pointer is captured only once the gesture is a drag. A captured pointer
 * hands the click to the capturing element, so capturing on pointerdown would
 * steal the click from whatever the press landed on — a link or button inside a
 * large handle (a whole task card) would stop working.
 *
 * Drop-zone targeting: drop zones are identified by a DOM attribute
 * (`data-drop-zone-index`) on a containing element. elementFromPoint at
 * each pointermove walks up the DOM from the hit element looking for that
 * attribute. This is identical to how HTML5 DnD resolves the target element
 * under the cursor, minus the native dragover event.
 */

/** The attribute that marks a drop zone; its value is the zone's index. */
export const DROP_ZONE_ATTRIBUTE = "data-drop-zone-index";

/** Minimum movement (in CSS pixels) before a pointerdown is treated as a
 *  drag rather than a click. Exported for tests. */
export const DRAG_THRESHOLD_PX = 4;

/** Pure: has the pointer moved more than the threshold from its start? */
export function exceedsDragThreshold(
  start: { x: number; y: number },
  current: { x: number; y: number },
  threshold: number = DRAG_THRESHOLD_PX,
): boolean {
  const dx = current.x - start.x;
  const dy = current.y - start.y;
  return dx * dx + dy * dy >= threshold * threshold;
}

export interface UsePointerDragArgs {
  /** Called once per gesture when movement exceeds threshold. `point` is where
   *  the pointer was when the drag began, so a caller can measure travel from it. */
  onStart: (index: number, point: { x: number; y: number }) => void;
  /** Called on each pointermove while dragging; `null` = not over a drop zone.
   *  `point` is where the pointer is, for a caller that resolves its own
   *  targets in addition to the drop zone. */
  onOver: (index: number | null, point: { x: number; y: number }) => void;
  /** Called on pointerup if the gesture became a drag and landed on a
   *  registered drop zone. Optional: a caller with no drop zones resolves its
   *  own target in `onEnd` instead. */
  onDrop?: (index: number, point: { x: number; y: number }) => void;
  /** Called when the gesture ends, whatever ended it: pointerup, pointercancel,
   *  Escape, a window blur or context menu, or a mouse release that never reached us. `released` carries where a
   *  real drag ended, or `null` when the gesture was cancelled or never became a
   *  drag — so a caller can resolve its own drop target even when the release
   *  missed every registered drop zone. */
  onEnd: (released: { x: number; y: number } | null) => void;
  /** Movement before a press becomes a drag. A large handle that is also a link (a whole card)
   *  needs more than the default, so a slightly shaky click still clicks. */
  thresholdPx?: number;
  /** Whether a press stops at the handle (default true: a canvas pan behind it must not claim
   *  the gesture). A handle on an ordinary page leaves it false, so a press still reaches
   *  page-level listeners such as an open popover's "click outside". */
  stopPressPropagation?: boolean;
}

export interface PointerDragHandlers {
  /** Handlers to spread on the handle element (source of the gesture). */
  handleProps: {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
  };
  /**
   * Swallows the click a real drag ends with, so releasing a handle never also
   * activates it (a link inside a whole-card handle). Opt-in: a surface whose
   * release must stay a click leaves it off. Only that one click is swallowed; a
   * gesture that ends without a click (cancel) arms nothing.
   */
  suppressDragClick: (e: React.MouseEvent<HTMLElement>) => void;
}

/**
 * Hit-test: given clientX/Y, walk the element-tree from the hit element
 * upward looking for a `data-drop-zone-index` attribute. Returns the index
 * as a number, or null if no drop zone is under the cursor.
 */
function hitTestDropZone(clientX: number, clientY: number): number | null {
  const el = document.elementFromPoint(clientX, clientY);
  if (!el) return null;
  let cursor: Element | null = el;
  while (cursor) {
    const attr = cursor.getAttribute(DROP_ZONE_ATTRIBUTE);
    if (attr !== null) {
      const n = Number.parseInt(attr, 10);
      return Number.isFinite(n) ? n : null;
    }
    cursor = cursor.parentElement;
  }
  return null;
}

export function usePointerDrag(args: UsePointerDragArgs): (index: number) => PointerDragHandlers {
  const { onStart, onOver, onDrop, onEnd, thresholdPx = DRAG_THRESHOLD_PX, stopPressPropagation = true } = args;

  // Refs so the globally-captured pointermove/pointerup handlers read the
  // latest callbacks without closing over stale values.
  const onStartRef = useRef(onStart);
  const onOverRef = useRef(onOver);
  const onDropRef = useRef(onDrop);
  const onEndRef = useRef(onEnd);
  onStartRef.current = onStart;
  onOverRef.current = onOver;
  onDropRef.current = onDrop;
  onEndRef.current = onEnd;

  // Cross-render state for the active gesture. Kept in refs because state
  // would require this hook to be per-handle, but we want ONE gesture at a
  // time across all handles.
  const activePointerId = useRef<number | null>(null);
  const startIndex = useRef<number | null>(null);
  const startXY = useRef<{ x: number; y: number } | null>(null);
  const isDragging = useRef(false);
  const captureEl = useRef<HTMLElement | null>(null);
  const suppressNextClick = useRef(false);
  const clickWatcher = useRef<(() => void) | null>(null);
  const interruptions = useRef<{ keydown: (e: KeyboardEvent) => void; interrupt: () => void } | null>(null);

  const disarmClickSuppression = useCallback(() => {
    suppressNextClick.current = false;
    if (!clickWatcher.current) return;
    document.removeEventListener("click", clickWatcher.current);
    clickWatcher.current = null;
  }, []);

  /**
   * Only the click a gesture actually produces may be swallowed. That click is
   * dispatched in the same task as the release, so the flag clears on the next
   * tick even when no click comes (a release outside the window); the first
   * click anywhere also disarms it on its way out. A drag never costs a handle
   * its next genuine click.
   */
  const armClickSuppression = useCallback(() => {
    disarmClickSuppression();
    suppressNextClick.current = true;
    const watcher = () => disarmClickSuppression();
    clickWatcher.current = watcher;
    document.addEventListener("click", watcher);
    window.setTimeout(() => {
      if (clickWatcher.current === watcher) disarmClickSuppression();
    }, 0);
  }, [disarmClickSuppression]);

  const detachInterruptions = useCallback(() => {
    const current = interruptions.current;
    if (!current) return;
    window.removeEventListener("keydown", current.keydown);
    window.removeEventListener("blur", current.interrupt);
    window.removeEventListener("contextmenu", current.interrupt);
    interruptions.current = null;
  }, []);

  const endGesture = useCallback(
    (didDrop: boolean, dropIndex: number | null, point: { x: number; y: number }, expectClick: boolean) => {
      detachInterruptions();
      const was = isDragging.current;
      const el = captureEl.current;
      const pid = activePointerId.current;
      activePointerId.current = null;
      startIndex.current = null;
      startXY.current = null;
      isDragging.current = false;
      captureEl.current = null;
      if (was && expectClick) armClickSuppression();
      if (el && pid !== null && el.hasPointerCapture?.(pid)) {
        try {
          el.releasePointerCapture(pid);
        } catch {
          // ignore — pointer may have been released by browser
        }
      }
      if (was && didDrop && dropIndex !== null) {
        onDropRef.current?.(dropIndex, point);
      }
      onEndRef.current(was && didDrop ? point : null);
    },
    [armClickSuppression, detachInterruptions],
  );

  const handlePointerMove = useCallback(
    (e: PointerEvent) => {
      if (e.pointerId !== activePointerId.current) return;
      // No button held any more: the release never reached us (a context menu, a window switch).
      // Ending here keeps a stale gesture from turning the next hover into a drag.
      if (e.pointerType === "mouse" && e.buttons === 0) {
        endGesture(false, null, { x: e.clientX, y: e.clientY }, false);
        return;
      }
      const start = startXY.current;
      const idx = startIndex.current;
      if (!start || idx === null) return;
      if (!isDragging.current) {
        if (!exceedsDragThreshold(start, { x: e.clientX, y: e.clientY }, thresholdPx)) return;
        isDragging.current = true;
        const el = captureEl.current;
        try {
          el?.setPointerCapture(e.pointerId);
        } catch {
          // ignore — the pointer may already be gone
        }
        onStartRef.current(idx, { x: e.clientX, y: e.clientY });
      }
      // A drag in progress must not select text or start a native drag on the way.
      e.preventDefault();
      onOverRef.current(hitTestDropZone(e.clientX, e.clientY), { x: e.clientX, y: e.clientY });
    },
    [endGesture, thresholdPx],
  );

  const handlePointerUp = useCallback(
    (e: PointerEvent) => {
      if (e.pointerId !== activePointerId.current) return;
      const dropIdx = isDragging.current ? hitTestDropZone(e.clientX, e.clientY) : null;
      endGesture(true, dropIdx, { x: e.clientX, y: e.clientY }, true);
    },
    [endGesture],
  );

  const handlePointerCancel = useCallback(
    (e: PointerEvent) => {
      if (e.pointerId !== activePointerId.current) return;
      // A cancelled pointer produces no click, so nothing may be armed for it.
      endGesture(false, null, { x: e.clientX, y: e.clientY }, false);
    },
    [endGesture],
  );

  /**
   * What ends a gesture without a release: Escape cancels a live drag; a window
   * blur (switching apps) or a context menu ends any gesture, because the release
   * may never reach us and a pen or touch pointer has no `buttons` to recover from.
   */
  const attachInterruptions = useCallback(() => {
    if (interruptions.current) return;
    const keydown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !isDragging.current) return;
      e.preventDefault();
      endGesture(false, null, startXY.current ?? { x: 0, y: 0 }, true);
    };
    const interrupt = () => endGesture(false, null, startXY.current ?? { x: 0, y: 0 }, false);
    interruptions.current = { keydown, interrupt };
    window.addEventListener("keydown", keydown);
    window.addEventListener("blur", interrupt);
    window.addEventListener("contextmenu", interrupt);
  }, [endGesture]);

  // Global listeners stay attached while a gesture is active. They
  // auto-detach when the component unmounts via the cleanup return.
  useEffect(() => {
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
      detachInterruptions();
      disarmClickSuppression();
    };
  }, [handlePointerMove, handlePointerUp, handlePointerCancel, detachInterruptions, disarmClickSuppression]);

  const suppressDragClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (!suppressNextClick.current) return;
      disarmClickSuppression();
      e.preventDefault();
      e.stopPropagation();
    },
    [disarmClickSuppression],
  );

  return useCallback(
    (index: number): PointerDragHandlers => ({
      handleProps: {
        onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
          // Only left-button / primary pointer starts a drag.
          if (e.button !== 0) return;
          // One gesture at a time: a second pointer must not orphan the first.
          if (activePointerId.current !== null) return;
          // A portalled child — a dropdown menu rendered into document.body — is a
          // React descendant but not a DOM one. Starting a gesture from it would
          // turn a menu click into a drag of the handle behind it.
          if (!e.currentTarget.contains(e.target as Node)) return;
          // Stop canvas pan from claiming the gesture.
          if (stopPressPropagation) e.stopPropagation();
          activePointerId.current = e.pointerId;
          startIndex.current = index;
          startXY.current = { x: e.clientX, y: e.clientY };
          isDragging.current = false;
          captureEl.current = e.currentTarget;
          attachInterruptions();
        },
      },
      suppressDragClick,
    }),
    [attachInterruptions, suppressDragClick, stopPressPropagation],
  );
}
