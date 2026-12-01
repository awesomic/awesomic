import { useCallback, useEffect, useRef, useState } from "react";

const STORAGE_PREFIX = "somic.dashboard.scroll.";
const HIGHLIGHT_DURATION_MS = 1500;
const SCROLL_DEBOUNCE_MS = 100;

interface SavedPosition {
  scrollTop: number;
  cardId: string | null;
}

interface UseDashboardScrollRestorationArgs {
  /**
   * Stable per-page key. Use the route path (e.g. "/projects" or "/recents") so
   * each dashboard page has its own saved scroll position.
   */
  storageKey: string;
  scrollRef: React.RefObject<HTMLElement | null>;
  /**
   * Whether the page's data is ready (cards mounted in the DOM). Restoration
   * is deferred until this is true — scrolling before content paints would
   * land at a position that no longer matches the layout.
   */
  ready: boolean;
  /**
   * Treat this mount's restoration as already done: the page starts at the top on purpose (a New chat
   * arrival). Spent once the list is ready, so a later change of address cannot bring the old position back.
   */
  skip?: boolean;
}

/** Persists scroll position + clicked-card highlight across remounts via sessionStorage. */
export function useDashboardScrollRestoration({
  storageKey,
  scrollRef,
  ready,
  skip = false,
}: UseDashboardScrollRestorationArgs) {
  const [highlightedCardId, setHighlightedCardId] = useState<string | null>(null);
  const restoredRef = useRef(false);
  const fullKey = `${STORAGE_PREFIX}${storageKey}`;

  // Restore on mount once the list is ready. Reset the gate when storageKey
  // changes so a single hook instance can serve multiple pages cleanly.
  useEffect(() => {
    restoredRef.current = false;
  }, [fullKey]);

  useEffect(() => {
    if (!ready || restoredRef.current) return;
    restoredRef.current = true;
    if (skip) return;
    const scroller = scrollRef.current;
    if (!scroller) return;
    const raw = sessionStorage.getItem(fullKey);
    if (!raw) return;
    let parsed: SavedPosition | null = null;
    try {
      parsed = JSON.parse(raw) as SavedPosition;
    } catch {
      sessionStorage.removeItem(fullKey);
      return;
    }
    if (!parsed) return;

    // Hoist timers so cleanup actually fires when the component unmounts —
    // a return from inside a `requestAnimationFrame` callback is dropped.
    let highlightTimer: ReturnType<typeof setTimeout> | null = null;
    const rafId = requestAnimationFrame(() => {
      scroller.scrollTo({ top: parsed.scrollTop, behavior: "auto" });
      if (parsed.cardId) {
        setHighlightedCardId(parsed.cardId);
        highlightTimer = setTimeout(() => setHighlightedCardId(null), HIGHLIGHT_DURATION_MS);
      }
    });
    return () => {
      cancelAnimationFrame(rafId);
      if (highlightTimer) clearTimeout(highlightTimer);
    };
  }, [ready, fullKey, scrollRef, skip]);

  // Save scroll position on scroll (debounced).
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    function handle() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const existingRaw = sessionStorage.getItem(fullKey);
        let cardId: string | null = null;
        if (existingRaw) {
          try {
            cardId = (JSON.parse(existingRaw) as SavedPosition).cardId ?? null;
          } catch {
            // Treat unreadable state as fresh.
          }
        }
        const payload: SavedPosition = { scrollTop: scroller!.scrollTop, cardId };
        sessionStorage.setItem(fullKey, JSON.stringify(payload));
      }, SCROLL_DEBOUNCE_MS);
    }
    scroller.addEventListener("scroll", handle, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", handle);
      if (timer) clearTimeout(timer);
    };
  }, [scrollRef, fullKey]);

  /**
   * Call inside a card's left-click handler (before navigation). Records both
   * the current scroll position and the clicked card id so the next mount can
   * restore them.
   */
  const recordCardClick = useCallback(
    (cardId: string) => {
      const scroller = scrollRef.current;
      if (!scroller) return;
      const payload: SavedPosition = { scrollTop: scroller.scrollTop, cardId };
      sessionStorage.setItem(fullKey, JSON.stringify(payload));
    },
    [scrollRef, fullKey],
  );

  return { highlightedCardId, recordCardClick };
}
