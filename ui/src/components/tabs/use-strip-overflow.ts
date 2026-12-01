import { useCallback, useLayoutEffect, useState } from "react";
import { TAB_ID_ATTR } from "./TabChip";

/**
 * A strip with more tabs than room scrolls sideways: the wheel (or a trackpad's vertical swipe)
 * moves it, the active tab is brought into view, and a faded edge says which side has more.
 */
export function useStripOverflow(
  listRef: React.RefObject<HTMLElement | null>,
  activeChipId: string | null,
  orderKey: string,
) {
  const [edges, setEdges] = useState({ left: false, right: false });
  const measure = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const left = list.scrollLeft > 1;
    const right = list.scrollLeft + list.clientWidth < list.scrollWidth - 1;
    setEdges((previous) => (previous.left === left && previous.right === right ? previous : { left, right }));
  }, [listRef]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `orderKey` re-measures after tabs open, close or move.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    measure();
    list.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(list);
    if (list.parentElement) observer?.observe(list.parentElement);
    // A mouse wheel only turns vertically: on a strip that scrolls sideways it scrolls the strip.
    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || list.scrollWidth <= list.clientWidth) return;
      event.preventDefault();
      list.scrollLeft += event.deltaY;
    };
    list.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      list.removeEventListener("scroll", measure);
      list.removeEventListener("wheel", onWheel);
      observer?.disconnect();
    };
  }, [listRef, measure, orderKey]);

  // The active tab is always in view, however it was reached (a shortcut, a link, a new tab).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `orderKey` re-checks when a tab opens at the far end.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || !activeChipId) return;
    const chip = [...list.querySelectorAll<HTMLElement>(`[${TAB_ID_ATTR}]`)].find(
      (el) => el.getAttribute(TAB_ID_ATTR) === activeChipId,
    );
    if (!chip) return;
    const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const edge = 24;
    const left = chip.offsetLeft - edge;
    const right = chip.offsetLeft + chip.offsetWidth + edge;
    if (left < list.scrollLeft) list.scrollTo({ left: Math.max(0, left), behavior: reduced ? "auto" : "smooth" });
    else if (right > list.scrollLeft + list.clientWidth)
      list.scrollTo({ left: right - list.clientWidth, behavior: reduced ? "auto" : "smooth" });
  }, [listRef, activeChipId, orderKey]);

  return edges;
}
