import { type RefObject, useCallback, useEffect, useRef } from "react";
import {
  GESTURE_DEADZONE_PX,
  isHorizontalGesture,
  resolveDragOffset,
  resolveSwipeRelease,
  VELOCITY_SAMPLE_MIN_MS,
} from "@/components/ui/use-swipe-to-close";

/** Width of the left strip that arms the gesture, matching the iOS back edge. */
export const EDGE_ARM_PX = 20;

const POP_DURATION_MS = 200;
const POP_TIMEOUT_MS = 260;
const SPRING_BACK_MS = 320;
/**
 * How long a back waits for the surface's owner to allow the exit. Long enough
 * for a Video Studio flush on a slow connection; short enough that a check that
 * never settles reads as a refusal instead of a frozen back button.
 */
export const CAN_LEAVE_TIMEOUT_MS = 5_000;
/** The longest a back stays closed behind a check that is still running past its deadline. */
export const CAN_LEAVE_SETTLE_CAP_MS = 30_000;

interface Point {
  x: number;
  y: number;
}

/** Whether a touch that started at `clientX` began inside the surface's back edge. */
export function isEdgeSwipeStart(clientX: number, boundsLeft: number): boolean {
  const offset = clientX - boundsLeft;
  return offset >= 0 && offset <= EDGE_ARM_PX;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Surfaces already sliding out. A second back — the arrow tapped twice, or a
 * swipe released onto a tap — would otherwise start its own transition and hand
 * back a second time, which navigates twice.
 */
const popping = new WeakSet<HTMLElement>();

/**
 * Slides a pushed mobile surface off to the right, then hands back. Callers that
 * are not the surface itself (a back button rendered inside it) go through this
 * so a tap and a swipe leave the same way.
 */
export function popMobileSurface(node: HTMLElement | null, done: () => void): void {
  if (!node || prefersReducedMotion()) {
    if (isPoppingMobileSurface(node)) return;
    done();
    return;
  }
  slideOut(node, done);
}

function clearSurfaceMotion(node: HTMLElement): void {
  node.style.transition = "";
  node.style.transform = "";
}

/**
 * Surfaces handed back but not yet put back on screen. Back is closed on them:
 * the history entry already moved, so a second back from the same render would
 * navigate twice.
 */
const handedBack = new WeakSet<HTMLElement>();

/** Without a history move to wait for (an overlay that just closes), put the surface back after this. */
const RESTORE_FALLBACK_MS = 1_000;

/**
 * The slide-out parks the surface off-screen, and an unmount is what normally
 * clears it. The same node often survives the hand-back instead — chat to chat
 * on one page instance, a split view reconciling both branches onto one node —
 * and stayed parked: a white page. So the surface is put back once the back
 * navigation has landed (its `popstate`, then two frames for React to commit),
 * or after a fallback delay when the hand-back moved no history. Clearing
 * transition and transform together snaps it home rather than sliding it back
 * in, and a node that did unmount is never touched.
 */
function restoreAfterHandBack(node: HTMLElement): void {
  handedBack.add(node);
  const frame = (callback: () => void) => {
    if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(callback);
    else window.setTimeout(callback, 16);
  };
  let settled = false;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  const restore = () => {
    if (settled) return;
    settled = true;
    window.removeEventListener?.("popstate", onPopState);
    if (fallback !== undefined) window.clearTimeout?.(fallback);
    handedBack.delete(node);
    if (node.isConnected && !popping.has(node)) clearSurfaceMotion(node);
  };
  const onPopState = () => frame(() => frame(restore));
  window.addEventListener?.("popstate", onPopState);
  fallback = window.setTimeout(restore, RESTORE_FALLBACK_MS);
}

function slideOut(node: HTMLElement, done: () => void): void {
  if (popping.has(node)) return;
  popping.add(node);
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    popping.delete(node);
    node.removeEventListener("transitionend", finish);
    restoreAfterHandBack(node);
    done();
  };
  node.style.transition = `transform ${POP_DURATION_MS}ms var(--ease-drawer-out)`;
  void node.offsetWidth;
  node.style.transform = "translate3d(100%,0,0)";
  node.addEventListener("transitionend", finish);
  window.setTimeout(finish, POP_TIMEOUT_MS);
}

/** Whether this surface is mid-pop, so a caller can skip a duplicate hand-back. */
export function isPoppingMobileSurface(node: HTMLElement | null): boolean {
  return Boolean(node && popping.has(node));
}

/** Surfaces whose exit is already under way, permission included. */
const leaving = new WeakSet<HTMLElement>();

/**
 * Permission first, motion second. Both ways out of a pushed surface — the back
 * control and the edge swipe — go through here, because sliding a panel away and
 * only then asking would leave it off-screen and still open when the owner
 * refuses to let go (a Video Studio flush that fails, say).
 *
 * The exit is reserved BEFORE the question is asked. Asking is asynchronous, and
 * a second back arriving while a Video Studio flush is still in flight would
 * otherwise start a second flush — two concurrent canvas saves for one back. The
 * reservation is released once the exit lands, refused or completed: React
 * reconciles the two branches of a split view onto the same DOM node, so a
 * reservation kept past the exit outlives the surface and makes every later
 * back on that node a no-op. A check that never settles, or throws, is a
 * refusal for the same reason: waiting on it unbounded kept the reservation and
 * ignored every later back.
 */
export async function leaveMobileSurface({
  node,
  canLeave,
  animate,
  hide,
  onRefused,
}: {
  /** The surface being left. Without it the exit cannot be deduplicated. */
  node?: HTMLElement | null;
  canLeave?: () => Promise<boolean>;
  animate: (done: () => void) => void;
  hide: () => void | Promise<void>;
  onRefused?: () => void;
}): Promise<void> {
  if (node) {
    if (leaving.has(node) || popping.has(node) || handedBack.has(node)) return;
    leaving.add(node);
  }
  if (canLeave) {
    const { allowed, timedOut, settled } = await askToLeave(canLeave);
    if (!allowed) {
      // A check still running past the deadline (a slow save) keeps the exit
      // reserved until it lands, so a second back cannot start a second save;
      // the cap keeps a check that never lands from closing back for good.
      if (node) {
        if (timedOut) void settled.then(() => leaving.delete(node));
        else leaving.delete(node);
      }
      onRefused?.();
      return;
    }
  }
  animate(() => {
    // `hide` may be async, so the reservation is dropped after it is asked to
    // run: releasing first leaves a window where a second back finds neither
    // `leaving` nor `popping` set and starts a duplicate exit.
    void hide();
    if (node) leaving.delete(node);
  });
}

/**
 * `canLeave` bounded by `CAN_LEAVE_TIMEOUT_MS`; a timeout or a failure answers "no".
 * `settled` resolves once the check itself has landed, or after
 * `CAN_LEAVE_SETTLE_CAP_MS` for one that never does.
 */
async function askToLeave(
  canLeave: () => Promise<boolean>,
): Promise<{ allowed: boolean; timedOut: boolean; settled: Promise<void> }> {
  let answer: Promise<boolean>;
  try {
    answer = canLeave();
  } catch {
    return { allowed: false, timedOut: false, settled: Promise.resolve() };
  }
  const TIMED_OUT = Symbol("timed-out");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), CAN_LEAVE_TIMEOUT_MS);
  });
  let outcome: boolean | typeof TIMED_OUT;
  try {
    outcome = await Promise.race([answer, timedOut]);
  } catch {
    outcome = false;
  }
  clearTimeout(timer);
  if (outcome !== TIMED_OUT) return { allowed: outcome === true, timedOut: false, settled: Promise.resolve() };
  let capTimer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<void>((resolve) => {
    capTimer = setTimeout(resolve, CAN_LEAVE_SETTLE_CAP_MS);
  });
  const landed = answer.then(
    () => undefined,
    () => undefined,
  );
  const settled = Promise.race([landed, cap]).then(() => clearTimeout(capTimer));
  return { allowed: false, timedOut: true, settled };
}

/** Whether this surface is already leaving, so a caller can skip a second exit. */
export function isLeavingMobileSurface(node: HTMLElement | null): boolean {
  return Boolean(node && (leaving.has(node) || popping.has(node) || handedBack.has(node)));
}

interface MobileEdgeSwipeBackOptions {
  enabled: boolean;
  targetRef: RefObject<HTMLElement | null>;
  onBack: () => void;
  /** Asked before the surface moves; a refusal springs the drag back instead. */
  canLeave?: () => Promise<boolean>;
}

/**
 * iOS-style edge-swipe back for a pushed mobile surface. A standalone PWA gets no
 * native back gesture, so the surface owns both: the finger drags it rightward 1:1
 * from the left edge and a release past the shared dismiss threshold pops it, and
 * the returned callback runs the same slide-out for a back button.
 */
export function useMobileEdgeSwipeBack({
  enabled,
  targetRef,
  onBack,
  canLeave,
}: MobileEdgeSwipeBackOptions): () => void {
  const onBackRef = useRef(onBack);
  const canLeaveRef = useRef(canLeave);

  useEffect(() => {
    onBackRef.current = onBack;
    canLeaveRef.current = canLeave;
  }, [canLeave, onBack]);

  useEffect(() => {
    const node = targetRef.current;
    if (!enabled || !node) return;

    let start: Point = { x: 0, y: 0 };
    let lastX = 0;
    let lastT = 0;
    let velocity = 0;
    let dragging = false;
    let decided = false;
    let owned = false;
    let touchDriven = false;

    const clearInline = () => clearSurfaceMotion(node);

    const begin = (point: Point, timeStamp: number): boolean => {
      if (handedBack.has(node) || !isEdgeSwipeStart(point.x, node.getBoundingClientRect().left)) return false;
      start = point;
      lastX = point.x;
      lastT = timeStamp;
      velocity = 0;
      dragging = true;
      decided = false;
      owned = false;
      return true;
    };

    const move = (point: Point, timeStamp: number): boolean => {
      if (!dragging) return false;
      const dx = point.x - start.x;
      const dy = point.y - start.y;
      if (!decided) {
        if (Math.abs(dx) < GESTURE_DEADZONE_PX && Math.abs(dy) < GESTURE_DEADZONE_PX) return false;
        decided = true;
        owned = dx > 0 && isHorizontalGesture(dx, dy);
        if (owned) node.style.transition = "none";
      }
      if (!owned) return false;
      const dt = timeStamp - lastT;
      if (dt >= VELOCITY_SAMPLE_MIN_MS) {
        velocity = (point.x - lastX) / dt;
        lastX = point.x;
        lastT = timeStamp;
      }
      node.style.transform = `translate3d(${resolveDragOffset(dx, "right")}px,0,0)`;
      return true;
    };

    const springBack = () => {
      node.style.transition = `transform ${SPRING_BACK_MS}ms var(--ease-spring-nav)`;
      node.style.transform = "translate3d(0,0,0)";
      const settle = () => {
        node.removeEventListener("transitionend", settle);
        clearInline();
      };
      node.addEventListener("transitionend", settle);
    };

    const end = (point: Point) => {
      if (!dragging) return;
      dragging = false;
      if (!owned) return;
      owned = false;
      const delta = point.x - start.x;
      const size = node.offsetWidth || window.innerWidth;
      if (resolveSwipeRelease(delta, velocity, size, "right") === "dismiss") {
        void leaveMobileSurface({
          node,
          ...(canLeaveRef.current ? { canLeave: canLeaveRef.current } : {}),
          animate: (done) => slideOut(node, done),
          hide: () => onBackRef.current(),
          onRefused: springBack,
        });
        return;
      }
      springBack();
    };

    // A gesture the browser or the OS takes away is not a release: it must put
    // the surface back, whatever distance the finger had covered. Routing it
    // through `end` would pop the panel on a cancel past the threshold.
    const cancel = () => {
      if (!dragging) return;
      dragging = false;
      if (!owned) return;
      owned = false;
      springBack();
    };

    const touchPoint = (touch: Touch): Point => ({ x: touch.clientX, y: touch.clientY });

    const onTouchStart = (e: TouchEvent) => {
      const touch = e.touches[0];
      if (!touch || e.touches.length > 1) return;
      touchDriven = begin(touchPoint(touch), e.timeStamp);
    };

    const onTouchMove = (e: TouchEvent) => {
      const touch = e.touches[0];
      if (!touchDriven || !touch) return;
      if (move(touchPoint(touch), e.timeStamp) && e.cancelable) e.preventDefault();
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (!touchDriven) return;
      const touch = e.changedTouches[0];
      end(touch ? touchPoint(touch) : start);
      touchDriven = false;
    };

    const onTouchCancel = () => {
      if (!touchDriven) return;
      cancel();
      touchDriven = false;
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === "touch" || touchDriven) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      begin({ x: e.clientX, y: e.clientY }, e.timeStamp);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType === "touch" || touchDriven) return;
      if (move({ x: e.clientX, y: e.clientY }, e.timeStamp)) e.preventDefault();
    };

    const onPointerUp = (e: PointerEvent) => {
      if (e.pointerType === "touch" || touchDriven) return;
      end({ x: e.clientX, y: e.clientY });
    };

    const onPointerCancel = (e: PointerEvent) => {
      if (e.pointerType === "touch" || touchDriven) return;
      cancel();
    };

    node.addEventListener("touchstart", onTouchStart, { passive: true });
    node.addEventListener("touchmove", onTouchMove, { passive: false });
    node.addEventListener("touchend", onTouchEnd);
    node.addEventListener("touchcancel", onTouchCancel);
    node.addEventListener("pointerdown", onPointerDown);
    node.addEventListener("pointermove", onPointerMove);
    node.addEventListener("pointerup", onPointerUp);
    node.addEventListener("pointercancel", onPointerCancel);
    return () => {
      node.removeEventListener("touchstart", onTouchStart);
      node.removeEventListener("touchmove", onTouchMove);
      node.removeEventListener("touchend", onTouchEnd);
      node.removeEventListener("touchcancel", onTouchCancel);
      node.removeEventListener("pointerdown", onPointerDown);
      node.removeEventListener("pointermove", onPointerMove);
      node.removeEventListener("pointerup", onPointerUp);
      node.removeEventListener("pointercancel", onPointerCancel);
      clearInline();
    };
  }, [enabled, targetRef]);

  return useCallback(() => {
    const node = enabled ? targetRef.current : null;
    void leaveMobileSurface({
      node,
      ...(canLeaveRef.current ? { canLeave: canLeaveRef.current } : {}),
      animate: (done) => popMobileSurface(node, done),
      hide: () => onBackRef.current(),
    });
  }, [enabled, targetRef]);
}
