import { type RefObject, useEffect, useRef } from "react";
import { haptic } from "@/lib/haptics";
import { consumePressClick, decidePressMove, decidePressStart, LONG_PRESS_DELAY_MS } from "@/lib/mobile-long-press";

/**
 * Fires once the finger has rested on the row long enough to mean "show me
 * this" rather than "open this". Any real movement cancels it, so a scroll or
 * a swipe never turns into a peek, and the browser's own long-press menu is
 * suppressed while the gesture is armed.
 */
export function useLongPress(
  ref: RefObject<HTMLElement | null>,
  onLongPress: (() => void) | undefined,
  enabled: boolean,
): { consumeClick: () => boolean } {
  const pressRef = useRef({ fired: false });
  const timerRef = useRef<number | null>(null);
  const startRef = useRef<{ x: number; y: number } | null>(null);
  const handlerRef = useRef(onLongPress);
  handlerRef.current = onLongPress;

  useEffect(() => {
    const node = ref.current;
    if (!enabled || !node) return;

    const clear = () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = null;
      startRef.current = null;
    };

    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!touch || decidePressStart(event.touches.length) === "cancel") {
        clear();
        return;
      }
      pressRef.current.fired = false;
      startRef.current = { x: touch.clientX, y: touch.clientY };
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        pressRef.current.fired = true;
        haptic("medium");
        handlerRef.current?.();
      }, LONG_PRESS_DELAY_MS);
    };

    const onTouchMove = (event: TouchEvent) => {
      const start = startRef.current;
      const touch = event.touches[0];
      if (!start || !touch) return;
      if (decidePressMove(event.touches.length, start, { x: touch.clientX, y: touch.clientY }) === "cancel") clear();
    };

    const onContextMenu = (event: Event) => {
      event.preventDefault();
    };

    node.addEventListener("touchstart", onTouchStart, { passive: true });
    node.addEventListener("touchmove", onTouchMove, { passive: true });
    node.addEventListener("touchend", clear);
    node.addEventListener("touchcancel", clear);
    node.addEventListener("contextmenu", onContextMenu);
    return () => {
      clear();
      node.removeEventListener("touchstart", onTouchStart);
      node.removeEventListener("touchmove", onTouchMove);
      node.removeEventListener("touchend", clear);
      node.removeEventListener("touchcancel", clear);
      node.removeEventListener("contextmenu", onContextMenu);
    };
  }, [ref, enabled]);

  return { consumeClick: () => consumePressClick(pressRef.current) };
}
