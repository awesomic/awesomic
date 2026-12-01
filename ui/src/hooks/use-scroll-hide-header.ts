import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  initialScrollHideHeaderState,
  nextScrollHideHeaderState,
  type ScrollHideHeaderState,
} from "@/lib/scroll-hide-header";

/** A scroll this soon after the reader's input, or after a scroll of theirs (momentum), is theirs. */
const READER_INPUT_WINDOW_MS = 150;
const MOMENTUM_GAP_MS = 100;

interface UseScrollHideHeaderOptions {
  scrollRef: RefObject<HTMLElement | null>;
  headerRef: RefObject<HTMLElement | null>;
}

interface UseScrollHideHeaderResult {
  hidden: boolean;
  /** The bar's measured height, for the scroller's matching top inset. */
  headerHeight: number;
  /** Shows the bar now, e.g. when focus moves into it. */
  reveal: () => void;
}

/**
 * Slides a phone's top bar away while the reader scrolls down `scrollRef` and
 * back on any scroll up. Its own passive listeners, so the scroller's existing
 * `onScroll` (tail-follow) is untouched; React re-renders only when the bar
 * actually flips. The bar is measured in a layout effect, so the first paint
 * already has the inset.
 */
export function useScrollHideHeader({ scrollRef, headerRef }: UseScrollHideHeaderOptions): UseScrollHideHeaderResult {
  const [hidden, setHidden] = useState(false);
  const [headerHeight, setHeaderHeight] = useState(0);
  const stateRef = useRef<ScrollHideHeaderState>(initialScrollHideHeaderState());
  const heightRef = useRef(0);

  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const measure = () => {
      const height = header.getBoundingClientRect().height;
      heightRef.current = height;
      setHeaderHeight(height);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => observer.disconnect();
  }, [headerRef]);

  // A passive effect: the scroller sits after the bar in the tree, so its ref is
  // only attached once every layout effect of this commit has run.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let pressing = false;
    let lastInputAt = Number.NEGATIVE_INFINITY;
    let lastReaderScrollAt = Number.NEGATIVE_INFINITY;
    const press = () => {
      pressing = true;
      lastInputAt = performance.now();
    };
    // Only a press that began on the list: a tap on Send, the composer or
    // "Jump to latest" must not make the scroll it triggers count as the reader's.
    const release = () => {
      if (!pressing) return;
      pressing = false;
      lastInputAt = performance.now();
    };
    const input = () => {
      lastInputAt = performance.now();
    };
    stateRef.current = initialScrollHideHeaderState(scroller.scrollTop);
    const onScroll = () => {
      const now = performance.now();
      const byReader =
        pressing || now - lastInputAt < READER_INPUT_WINDOW_MS || now - lastReaderScrollAt < MOMENTUM_GAP_MS;
      if (byReader) lastReaderScrollAt = now;
      const next = nextScrollHideHeaderState(stateRef.current, {
        scrollTop: scroller.scrollTop,
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight,
        headerHeight: heightRef.current,
        byReader,
      });
      if (next === stateRef.current) return;
      stateRef.current = next;
      setHidden(next.hidden);
    };
    const passive = { passive: true } as const;
    scroller.addEventListener("scroll", onScroll, passive);
    scroller.addEventListener("touchstart", press, passive);
    scroller.addEventListener("pointerdown", press, passive);
    scroller.addEventListener("wheel", input, passive);
    scroller.addEventListener("keydown", input, passive);
    // A finger or the scrollbar can be released outside the list.
    window.addEventListener("touchend", release, passive);
    window.addEventListener("touchcancel", release, passive);
    window.addEventListener("pointerup", release, passive);
    window.addEventListener("pointercancel", release, passive);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      scroller.removeEventListener("touchstart", press);
      scroller.removeEventListener("pointerdown", press);
      scroller.removeEventListener("wheel", input);
      scroller.removeEventListener("keydown", input);
      window.removeEventListener("touchend", release);
      window.removeEventListener("touchcancel", release);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
    };
  }, [scrollRef]);

  const reveal = useCallback(() => {
    stateRef.current = { ...stateRef.current, hidden: false, anchor: stateRef.current.lastTop };
    setHidden(false);
  }, []);

  return { hidden, headerHeight, reveal };
}
