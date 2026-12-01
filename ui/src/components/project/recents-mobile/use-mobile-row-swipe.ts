import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { isChatV1Enabled } from "@/lib/chat-v1";
import { haptic } from "@/lib/haptics";
import {
  isCommitDistance,
  isHorizontalGesture,
  resolveSwipeOffset,
  resolveSwipeRelease,
  SWIPE_DEADZONE_PX,
  type SwipeSide,
  startsInBackEdge,
  swipeSideOf,
} from "@/lib/mobile-row-swipe";
import { useAuthStore } from "@/stores/auth-store";

export interface MobileRowSwipeOptions {
  enabled: boolean;
  leadingWidth: number;
  trailingWidth: number;
  onLeadingCommit: () => void;
  onTrailingCommit: () => void;
}

export interface MobileRowSwipeState {
  /** True once for the click that follows a gesture, so it cannot open the row. */
  consumeClick: () => boolean;
  offset: number;
  side: SwipeSide | null;
  dragging: boolean;
  armed: boolean;
  close: () => void;
  /**
   * Abandon the touch that is in progress and ignore the rest of it. The long
   * press fires from the same finger inside the swipe's 8px deadzone, so
   * without this the peek would open and the continuing drag would still
   * commit an archive behind it.
   */
  cancelGesture: () => void;
}

let closeOpenRow: (() => void) | null = null;

export function useMobileRowSwipe(
  ref: RefObject<HTMLElement | null>,
  { enabled, leadingWidth, trailingWidth, onLeadingCommit, onTrailingCommit }: MobileRowSwipeOptions,
): MobileRowSwipeState {
  const [offset, setOffset] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [armed, setArmed] = useState(false);
  const restRef = useRef(0);
  const offsetRef = useRef(0);
  const startRef = useRef<{ x: number; y: number; time: number } | null>(null);
  const lastRef = useRef<{ x: number; time: number } | null>(null);
  const ownedRef = useRef(false);
  const blockedRef = useRef(false);
  // The row passes fresh arrows every render; holding them in a ref keeps the
  // four touch listeners from being torn down and re-added on every frame of a
  // drag, and on every list poll.
  const commitRef = useRef({ onLeadingCommit, onTrailingCommit });
  commitRef.current = { onLeadingCommit, onTrailingCommit };
  // A gesture that sprang back still ends in a click; swallow that one.
  const swallowClickRef = useRef(false);
  // The row cannot change width mid-gesture, so measure it once.
  const rowWidthRef = useRef(0);

  const close = useCallback(() => {
    restRef.current = 0;
    offsetRef.current = 0;
    setOffset(0);
    setArmed(false);
    if (closeOpenRow === close) closeOpenRow = null;
  }, []);

  const cancelGesture = useCallback(() => {
    blockedRef.current = true;
    ownedRef.current = false;
    setDragging(false);
    setArmed(false);
    close();
  }, [close]);

  useEffect(() => {
    const node = ref.current;
    if (!enabled || !node) return;

    const widthFor = (dx: number) => (dx < 0 ? trailingWidth : leadingWidth);

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length > 1) return;
      const touch = event.touches[0];
      if (!touch) return;
      ownedRef.current = false;
      // A touch that begins in the back-gesture strip is a back swipe, so it is
      // never a row swipe: mark it blocked and let it end without acting.
      blockedRef.current = startsInBackEdge(touch.clientX);
      if (blockedRef.current) {
        startRef.current = null;
        return;
      }
      startRef.current = { x: touch.clientX, y: touch.clientY, time: event.timeStamp };
      lastRef.current = { x: touch.clientX, time: event.timeStamp };
      rowWidthRef.current = node.getBoundingClientRect().width;
    };

    const onTouchMove = (event: TouchEvent) => {
      if (blockedRef.current) return;
      const start = startRef.current;
      const touch = event.touches[0];
      if (!start || !touch) return;
      const dx = touch.clientX - start.x + restRef.current;
      const rawX = touch.clientX - start.x;
      const rawY = touch.clientY - start.y;

      if (!ownedRef.current) {
        if (Math.abs(rawX) < SWIPE_DEADZONE_PX && Math.abs(rawY) < SWIPE_DEADZONE_PX) return;
        if (!isHorizontalGesture(rawX, rawY)) {
          startRef.current = null;
          return;
        }
        ownedRef.current = true;
        setDragging(true);
        if (closeOpenRow && closeOpenRow !== close) closeOpenRow();
        closeOpenRow = close;
      }

      if (event.cancelable) event.preventDefault();
      lastRef.current = { x: touch.clientX, time: event.timeStamp };
      const width = widthFor(dx);
      const next = width > 0 ? resolveSwipeOffset(dx, width) : 0;
      offsetRef.current = next;
      setOffset(next);
      setArmed(isCommitDistance(next, rowWidthRef.current, width));
    };

    const onTouchEnd = (event: TouchEvent) => {
      const start = startRef.current;
      startRef.current = null;
      if (blockedRef.current) {
        blockedRef.current = false;
        return;
      }
      if (!start || !ownedRef.current) return;
      ownedRef.current = false;
      swallowClickRef.current = true;
      setDragging(false);
      const last = lastRef.current;
      const elapsed = last ? Math.max(event.timeStamp - last.time, 1) : 1;
      const velocity = last ? (last.x - start.x) / Math.max(event.timeStamp - start.time, elapsed) : 0;
      const live = offsetRef.current;
      const width = widthFor(live);
      const release = resolveSwipeRelease(live, velocity, width, rowWidthRef.current);
      setArmed(false);
      if (release.kind === "commit") {
        if (isChatV1Enabled(useAuthStore.getState().user)) haptic("light");
        restRef.current = 0;
        offsetRef.current = 0;
        setOffset(0);
        if (closeOpenRow === close) closeOpenRow = null;
        if (release.side === "trailing") commitRef.current.onTrailingCommit();
        else commitRef.current.onLeadingCommit();
        return;
      }
      if (release.kind === "rest") {
        const resting = release.side === "trailing" ? -trailingWidth : leadingWidth;
        restRef.current = resting;
        offsetRef.current = resting;
        setOffset(resting);
        closeOpenRow = close;
        return;
      }
      close();
    };

    const onTouchCancel = () => {
      startRef.current = null;
      blockedRef.current = false;
      if (!ownedRef.current) return;
      ownedRef.current = false;
      setDragging(false);
      setArmed(false);
      close();
    };

    node.addEventListener("touchstart", onTouchStart, { passive: true });
    node.addEventListener("touchmove", onTouchMove, { passive: false });
    node.addEventListener("touchend", onTouchEnd);
    node.addEventListener("touchcancel", onTouchCancel);
    return () => {
      node.removeEventListener("touchstart", onTouchStart);
      node.removeEventListener("touchmove", onTouchMove);
      node.removeEventListener("touchend", onTouchEnd);
      node.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [ref, enabled, leadingWidth, trailingWidth, close]);

  useEffect(() => {
    if (offset === 0) return;
    const node = ref.current;
    const dismiss = () => close();
    // A tap anywhere else puts the row back — the same expectation every
    // messenger sets. Scrolling closes it too.
    const dismissOutside = (event: Event) => {
      const target = event.target;
      if (node && target instanceof Node && node.contains(target)) return;
      close();
    };
    window.addEventListener("scroll", dismiss, { passive: true, capture: true });
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("touchstart", dismissOutside, true);
    return () => {
      window.removeEventListener("scroll", dismiss, { capture: true });
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("touchstart", dismissOutside, true);
    };
  }, [offset, close, ref]);

  useEffect(
    () => () => {
      if (closeOpenRow === close) closeOpenRow = null;
    },
    [close],
  );

  return {
    offset,
    side: swipeSideOf(offset),
    dragging,
    armed,
    close,
    cancelGesture,
    consumeClick: () => {
      if (!swallowClickRef.current) return false;
      swallowClickRef.current = false;
      return true;
    },
  };
}
