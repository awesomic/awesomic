import { useEffect } from "react";
import { haptic } from "@/lib/haptics";

/**
 * Marks a region inside a panel that scrolls sideways itself (a row of tabs): a drag that starts there
 * scrolls the row and never drags the panel closed.
 */
export const SWIPE_CLOSE_EXEMPT_ATTR = "data-swipe-close-exempt";

/** Whether a gesture that starts on `node` belongs to a region that scrolls sideways itself. */
export function startsInSwipeExemptRegion(node: Element | null): boolean {
  return Boolean(node?.closest(`[${SWIPE_CLOSE_EXEMPT_ATTR}]`));
}

export type SwipeDirection = "left" | "right" | "down";

/** Below this travel (px) on both axes the gesture is still an undecided tap. */
export const GESTURE_DEADZONE_PX = 8;
/** Horizontal travel must beat vertical by this ratio to own the gesture. */
const DIRECTION_LOCK_RATIO = 1.2;
/** Release past this fraction of the panel size dismisses it. */
const DISMISS_DISTANCE_RATIO = 0.3;
/** Release above this speed (px/ms toward the exit) flings it closed. */
const FLICK_VELOCITY = 0.4;
/** Coalesced move events can land sub-millisecond apart; sampling those turns
 *  a few pixels of travel into a bogus fling, so wait for a real interval. */
export const VELOCITY_SAMPLE_MIN_MS = 4;

/** Whether a horizontal drag has clearly won over vertical scroll intent. */
export function isHorizontalGesture(dx: number, dy: number): boolean {
  return Math.abs(dx) > Math.abs(dy) * DIRECTION_LOCK_RATIO;
}

/** Clamp finger travel to the axis and sign the panel can actually move along. */
export function resolveDragOffset(delta: number, direction: SwipeDirection): number {
  return direction === "left" ? Math.min(0, delta) : Math.max(0, delta);
}

/** Decide the release outcome from travel + velocity relative to the panel size. */
export function resolveSwipeRelease(
  delta: number,
  velocity: number,
  size: number,
  direction: SwipeDirection,
): "dismiss" | "spring" {
  const pastThreshold =
    direction === "left" ? delta < -size * DISMISS_DISTANCE_RATIO : delta > size * DISMISS_DISTANCE_RATIO;
  const flick = direction === "left" ? velocity < -FLICK_VELOCITY : velocity > FLICK_VELOCITY;
  return pastThreshold || flick ? "dismiss" : "spring";
}

interface SwipeToCloseOptions {
  enabled: boolean;
  /** CSS selector for the portalled panel element (Radix content is not in the ref tree). */
  selector: string;
  onClose: () => void;
  /** Edge the panel exits toward. "left" = a left-anchored panel dismissed by swiping left. */
  direction?: SwipeDirection;
  /** Scrim to fade with drag distance. */
  overlaySelector?: string;
  /** When set, only gestures starting inside this selector drag (e.g. a sheet's grab handle). */
  grabSelector?: string;
}

interface Point {
  x: number;
  y: number;
}

/**
 * iOS-style swipe-to-dismiss for an off-canvas panel (nav Sheet, bottom Drawer).
 * The panel tracks the finger 1:1, the scrim dims with drag distance, and on
 * release it either flings closed (past 30% of the panel size or a fast flick) or
 * springs back. Touch events drive it on phones — iOS hands the gesture to its
 * own scrolling and stops delivering pointermove unless `touchmove` is cancelled —
 * with pointer events kept for mouse/trackpad drags. Listeners live on `document`
 * and the panel is resolved on gesture start via `closest()`, because Radix
 * portals the content in after this hook's effect runs.
 */
export function useSwipeToClose({
  enabled,
  selector,
  onClose,
  direction = "left",
  overlaySelector = '[data-slot="sheet-overlay"]',
  grabSelector,
}: SwipeToCloseOptions) {
  useEffect(() => {
    if (!enabled) return;

    const vertical = direction === "down";
    const exitSign = direction === "left" ? -1 : 1;
    const overlayOf = (el: HTMLElement) => el.ownerDocument.querySelector<HTMLElement>(overlaySelector);

    let el: HTMLElement | null = null;
    let start: Point = { x: 0, y: 0 };
    let lastMain = 0;
    let lastT = 0;
    let velocity = 0;
    let dragging = false;
    let decided = false;
    let owned = false;
    let touchDriven = false;

    const clearInline = (node: HTMLElement) => {
      node.style.transition = "";
      node.style.transform = "";
      node.style.animation = "";
      const ov = overlayOf(node);
      if (ov) {
        ov.style.transition = "";
        ov.style.opacity = "";
      }
    };

    const begin = (target: EventTarget | null, point: Point, timeStamp: number): boolean => {
      const node = target as HTMLElement | null;
      if (grabSelector && !node?.closest(grabSelector)) return false;
      if (startsInSwipeExemptRegion(node)) return false;
      const panel = node?.closest<HTMLElement>(selector) ?? null;
      if (!panel) return false;
      el = panel;
      start = point;
      lastMain = vertical ? point.y : point.x;
      lastT = timeStamp;
      velocity = 0;
      dragging = true;
      decided = false;
      owned = false;
      return true;
    };

    /** Returns true once the drag owns the gesture (caller cancels native scroll). */
    const move = (point: Point, timeStamp: number): boolean => {
      if (!dragging || !el) return false;
      const dx = point.x - start.x;
      const dy = point.y - start.y;
      if (!decided) {
        if (Math.abs(dx) < GESTURE_DEADZONE_PX && Math.abs(dy) < GESTURE_DEADZONE_PX) return false;
        decided = true;
        owned = vertical ? !isHorizontalGesture(dx, dy) : isHorizontalGesture(dx, dy);
        if (owned) {
          // Take over from any running open/close keyframe and follow the finger.
          el.style.animation = "none";
          el.style.transition = "none";
        }
      }
      if (!owned) return false;
      const main = vertical ? point.y : point.x;
      const dt = timeStamp - lastT;
      if (dt >= VELOCITY_SAMPLE_MIN_MS) {
        velocity = (main - lastMain) / dt;
        lastMain = main;
        lastT = timeStamp;
      }
      const drag = resolveDragOffset(vertical ? dy : dx, direction);
      el.style.transform = vertical ? `translate3d(0,${drag}px,0)` : `translate3d(${drag}px,0,0)`;
      const ov = overlayOf(el);
      const size = vertical ? el.offsetHeight || window.innerHeight : el.offsetWidth || window.innerWidth;
      if (ov) ov.style.opacity = String(Math.max(0, 1 - Math.abs(drag) / size));
      return true;
    };

    const end = (point: Point) => {
      if (!dragging || !el) return;
      const node = el;
      dragging = false;
      if (!owned) {
        el = null;
        return;
      }
      const delta = vertical ? point.y - start.y : point.x - start.x;
      const size = vertical ? node.offsetHeight || window.innerHeight : node.offsetWidth || window.innerWidth;
      const ov = overlayOf(node);
      el = null;

      if (resolveSwipeRelease(delta, velocity, size, direction) === "dismiss") {
        haptic("light");
        node.style.transition = "transform 200ms cubic-bezier(0.32,0,0.67,0)";
        node.style.transform = vertical ? "translate3d(0,100%,0)" : `translate3d(${exitSign * 100}%,0,0)`;
        if (ov) {
          ov.style.transition = "opacity 200ms linear";
          ov.style.opacity = "0";
        }
        let closed = false;
        const finish = () => {
          if (closed) return;
          closed = true;
          node.removeEventListener("transitionend", finish);
          // Panel is already off-screen — skip Radix's exit keyframe so it doesn't
          // snap back to 0 before animating out, then let React unmount it.
          node.style.animation = "none";
          onClose();
        };
        node.addEventListener("transitionend", finish);
        window.setTimeout(finish, 260);
      } else {
        node.style.transition = "transform 320ms var(--ease-spring-nav)";
        node.style.transform = "translate3d(0,0,0)";
        if (ov) {
          ov.style.transition = "opacity 320ms linear";
          ov.style.opacity = "1";
        }
        const settle = () => {
          node.removeEventListener("transitionend", settle);
          clearInline(node);
        };
        node.addEventListener("transitionend", settle);
      }
    };

    const touchPoint = (touch: Touch): Point => ({ x: touch.clientX, y: touch.clientY });

    const onTouchStart = (e: TouchEvent) => {
      const touch = e.touches[0];
      if (!touch || e.touches.length > 1) return;
      touchDriven = begin(e.target, touchPoint(touch), e.timeStamp);
    };

    const onTouchMove = (e: TouchEvent) => {
      const touch = e.touches[0];
      if (!touchDriven || !touch) return;
      // Cancelling keeps iOS from stealing the gesture for its own scrolling,
      // which would otherwise end the drag with a pointercancel.
      if (move(touchPoint(touch), e.timeStamp) && e.cancelable) e.preventDefault();
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (!touchDriven) return;
      const touch = e.changedTouches[0];
      end(touch ? touchPoint(touch) : { x: start.x, y: start.y });
      touchDriven = false;
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === "touch" || touchDriven) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      begin(e.target, { x: e.clientX, y: e.clientY }, e.timeStamp);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType === "touch" || touchDriven) return;
      if (move({ x: e.clientX, y: e.clientY }, e.timeStamp)) e.preventDefault();
    };

    const onPointerUp = (e: PointerEvent) => {
      if (e.pointerType === "touch" || touchDriven) return;
      end({ x: e.clientX, y: e.clientY });
    };

    document.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
    document.addEventListener("touchmove", onTouchMove, { capture: true, passive: false });
    document.addEventListener("touchend", onTouchEnd, true);
    document.addEventListener("touchcancel", onTouchEnd, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointermove", onPointerMove, true);
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("pointercancel", onPointerUp, true);
    return () => {
      document.removeEventListener("touchstart", onTouchStart, true);
      document.removeEventListener("touchmove", onTouchMove, true);
      document.removeEventListener("touchend", onTouchEnd, true);
      document.removeEventListener("touchcancel", onTouchEnd, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointermove", onPointerMove, true);
      document.removeEventListener("pointerup", onPointerUp, true);
      document.removeEventListener("pointercancel", onPointerUp, true);
      if (el) clearInline(el);
    };
  }, [enabled, selector, onClose, direction, overlaySelector, grabSelector]);
}
