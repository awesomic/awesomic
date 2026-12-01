import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  CHAT_READING_ANCHOR_DATA_ATTRIBUTE,
  CHAT_TAIL_SETTLE_WINDOW_MS,
  CHAT_TAIL_SETTLED_PX,
  CHAT_WORK_PREVIEW_LAYOUT_WILL_CHANGE_EVENT,
  type ChatScrollCorrectionKind,
  type ChatScrollCorrectionScheduler,
  type ChatTailFollowState,
  chatTailDistance,
  chatTailFollowReducer,
  createChatScrollCorrectionScheduler,
  createChatTailFollowState,
  isApproachingChatTail,
  isWithinChatTail,
  resolveAnchorScrollAdjustment,
  resolveChatScrollBehavior,
  resolveChatTailRecoveryCorrection,
  selectReadingCheckpointIndex,
  shouldResettleChatTail,
} from "../lib/chat-tail-follow";

interface UseChatTailFollowOptions {
  scrollerRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  sessionKey: string;
  semanticRevision: string | null;
  /** The chat is hidden or not mounted. Re-enabling binds the scroller's listeners again: it may be a new element. */
  disabled: boolean;
}

interface UseChatTailFollowResult {
  followsTail: boolean;
  pendingSemanticUpdates: number;
  explicitScrollBehavior: ScrollBehavior;
  handleScroll: (scroller: HTMLDivElement, pauseForReaderIntent?: boolean) => boolean;
  pauseFollowing: () => void;
  cancelProgrammaticFollow: () => void;
  backToLive: () => void;
}

interface ReadingAnchor {
  element: HTMLElement;
  relativeTop: number;
}

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const EXPLICIT_SMOOTH_SCROLL_GUARD_MS = 1_000;
/** iOS momentum keeps scrolling after the finger lifts; that tail is still the reader's. */
const READER_MOMENTUM_MS = 1_500;
const READER_WHEEL_OR_KEY_MS = 400;
const STABLE_CHAT_ANCHOR_SELECTOR = [
  `[${CHAT_READING_ANCHOR_DATA_ATTRIBUTE}]`,
  "[data-work-preview-id]",
  "[data-chat-checkpoint-id]",
  "[data-streaming-message-id]",
].join(", ");
/**
 * Chat disclosure triggers: the shared Mira `CollapsibleTrigger` (its slot) behind the
 * tool, sub-agent, and Work disclosures, and a native `<details>` toggle's `summary`.
 */
const DISCLOSURE_TRIGGER_SELECTOR = '[data-slot="collapsible-trigger"], summary';

export function useChatTailFollow({
  scrollerRef,
  contentRef,
  sessionKey,
  semanticRevision,
  disabled,
}: UseChatTailFollowOptions): UseChatTailFollowResult {
  const [state, setState] = useState<ChatTailFollowState>(() =>
    createChatTailFollowState(sessionKey, semanticRevision),
  );
  const stateRef = useRef(state);
  const disabledRef = useRef(disabled);
  const previousDisabledRef = useRef(disabled);
  const historyRecoveryPendingRef = useRef(false);
  const readingAnchorRef = useRef<ReadingAnchor | null>(null);
  // The reader's place captured just before a Work Preview changes its own size.
  const layoutTransactionRef = useRef<ReadingAnchor | null>(null);
  const programmaticFollowUntilRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const mountedRef = useRef(false);
  const prefersReducedMotion = usePrefersReducedMotion();
  const prefersReducedMotionRef = useRef(prefersReducedMotion);
  const schedulerRef = useRef<ChatScrollCorrectionScheduler | null>(null);
  const tailSettleUntilRef = useRef(0);
  const tailSettleAttemptsRef = useRef(0);
  const tailSettleFrameRef = useRef<number | null>(null);
  const resettlePendingRef = useRef(false);
  const smoothSettleRef = useRef<(() => void) | null>(null);
  const readerTouchingRef = useRef(false);
  const readerActiveUntilRef = useRef(0);
  // Until when the window's own resize owns the scroll position (see `repin`).
  const viewportResizeUntilRef = useRef(0);

  disabledRef.current = disabled;
  prefersReducedMotionRef.current = prefersReducedMotion;

  const apply = useCallback((action: Parameters<typeof chatTailFollowReducer>[1]) => {
    const next = chatTailFollowReducer(stateRef.current, action);
    if (next === stateRef.current) return;
    stateRef.current = next;
    setState(next);
  }, []);

  const abortLayoutTransaction = useCallback(() => {
    layoutTransactionRef.current = null;
  }, []);

  const isReaderActive = useCallback(
    () => readerTouchingRef.current || performance.now() < readerActiveUntilRef.current,
    [],
  );

  const cancelTailSettle = useCallback(() => {
    tailSettleUntilRef.current = 0;
    tailSettleAttemptsRef.current = 0;
    resettlePendingRef.current = false;
    if (tailSettleFrameRef.current !== null) window.cancelAnimationFrame(tailSettleFrameRef.current);
    tailSettleFrameRef.current = null;
    smoothSettleRef.current?.();
    smoothSettleRef.current = null;
  }, []);

  // Reads where the last tail scroll actually landed and pins it again when it
  // came up short. `scheduler` is read through its ref: it is created after
  // this callback, and both live for the hook's whole life.
  const verifyTailSettled = useCallback(() => {
    tailSettleFrameRef.current = null;
    const scroller = scrollerRef.current;
    if (!scroller || disabledRef.current) return;
    const distanceFromTail = chatTailDistance(scroller);
    const resettle = shouldResettleChatTail({
      followsTail: stateRef.current.followsTail,
      readerActive: isReaderActive(),
      distanceFromTail,
      now: performance.now(),
      settleUntil: tailSettleUntilRef.current,
      attempts: tailSettleAttemptsRef.current,
    });
    if (!resettle) {
      if (distanceFromTail <= CHAT_TAIL_SETTLED_PX) tailSettleAttemptsRef.current = 0;
      return;
    }
    tailSettleAttemptsRef.current += 1;
    resettlePendingRef.current = true;
    schedulerRef.current?.request("tail");
  }, [isReaderActive, scrollerRef]);

  const requestTailSettleCheck = useCallback(() => {
    if (tailSettleFrameRef.current !== null || smoothSettleRef.current) return;
    tailSettleFrameRef.current = window.requestAnimationFrame(verifyTailSettled);
  }, [verifyTailSettled]);

  // A smooth scroll is checked once it has finished, never mid-flight, so the
  // glide is not cut short. `scrollend` where the engine has it; the guard
  // timer everywhere else.
  const openTailSettle = useCallback(
    (scroller: HTMLDivElement, behavior: ScrollBehavior) => {
      const now = performance.now();
      const smooth = behavior === "smooth";
      // A fresh reason to scroll (new content, a resize, a send) earns fresh
      // attempts; only back-to-back re-pins of the same landing count down.
      if (!resettlePendingRef.current) tailSettleAttemptsRef.current = 0;
      resettlePendingRef.current = false;
      tailSettleUntilRef.current = now + (smooth ? EXPLICIT_SMOOTH_SCROLL_GUARD_MS : 0) + CHAT_TAIL_SETTLE_WINDOW_MS;
      smoothSettleRef.current?.();
      smoothSettleRef.current = null;
      if (!smooth) {
        requestTailSettleCheck();
        return;
      }
      if (tailSettleFrameRef.current !== null) window.cancelAnimationFrame(tailSettleFrameRef.current);
      tailSettleFrameRef.current = null;
      let timer = 0;
      const finish = () => {
        dispose();
        programmaticFollowUntilRef.current = 0;
        requestTailSettleCheck();
      };
      const dispose = () => {
        window.clearTimeout(timer);
        scroller.removeEventListener("scrollend", finish);
        if (smoothSettleRef.current === dispose) smoothSettleRef.current = null;
      };
      scroller.addEventListener("scrollend", finish);
      timer = window.setTimeout(finish, EXPLICIT_SMOOTH_SCROLL_GUARD_MS);
      smoothSettleRef.current = dispose;
    },
    [requestTailSettleCheck],
  );

  const runCorrection = useCallback(
    (kind: ChatScrollCorrectionKind) => {
      const scroller = scrollerRef.current;
      if (!scroller || disabledRef.current || scroller.offsetParent === null) {
        abortLayoutTransaction();
        return;
      }

      if (kind === "explicit_tail" || stateRef.current.followsTail) {
        const behavior = resolveChatScrollBehavior(kind, prefersReducedMotionRef.current);
        abortLayoutTransaction();
        // Already resting on the bottom: a second write would only stop an iOS
        // fling or restart a smooth scroll, so the view is left alone.
        if (behavior === "smooth" || chatTailDistance(scroller) > CHAT_TAIL_SETTLED_PX) {
          scroller.scrollTo({ top: scroller.scrollHeight, behavior });
        }
        readingAnchorRef.current = null;
        if (behavior === "smooth") {
          programmaticFollowUntilRef.current = performance.now() + EXPLICIT_SMOOTH_SCROLL_GUARD_MS;
        } else {
          programmaticFollowUntilRef.current = 0;
        }
        openTailSettle(scroller, behavior);
        historyRecoveryPendingRef.current = false;
        return;
      }

      const anchor = layoutTransactionRef.current ?? readingAnchorRef.current;
      if (!anchor) {
        readingAnchorRef.current = captureReadingAnchor(scroller, contentRef.current);
        historyRecoveryPendingRef.current = false;
        return;
      }
      if (!anchor.element.isConnected || !scroller.contains(anchor.element)) {
        abortLayoutTransaction();
        readingAnchorRef.current = captureReadingAnchor(scroller, contentRef.current);
        historyRecoveryPendingRef.current = false;
        return;
      }
      const currentTop = anchor.element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      const adjustment = resolveAnchorScrollAdjustment(anchor.relativeTop, currentTop);
      if (adjustment !== 0) scroller.scrollTop += adjustment;
      readingAnchorRef.current = {
        element: anchor.element,
        relativeTop: anchor.element.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
      };
      layoutTransactionRef.current = null;
      historyRecoveryPendingRef.current = false;
    },
    [abortLayoutTransaction, contentRef, openTailSettle, scrollerRef],
  );

  if (schedulerRef.current === null) {
    schedulerRef.current = createChatScrollCorrectionScheduler({
      requestFrame: (callback) => window.requestAnimationFrame(callback),
      cancelFrame: (frameId) => window.cancelAnimationFrame(frameId),
      run: runCorrection,
    });
  }
  const scheduler = schedulerRef.current;

  useLayoutEffect(() => {
    const wasDisabled = previousDisabledRef.current;
    previousDisabledRef.current = disabled;
    if (disabled) {
      historyRecoveryPendingRef.current = false;
      abortLayoutTransaction();
      cancelTailSettle();
      scheduler.cancel();
      return;
    }
    const recovery = resolveChatTailRecoveryCorrection(wasDisabled, disabled, stateRef.current.followsTail);
    historyRecoveryPendingRef.current = recovery === "anchor";
    if (recovery) scheduler.request(recovery);
  }, [abortLayoutTransaction, cancelTailSettle, disabled, scheduler]);

  useLayoutEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      if (!disabledRef.current) scheduler.request("tail");
      return;
    }

    if (stateRef.current.sessionKey !== sessionKey) {
      historyRecoveryPendingRef.current = false;
      abortLayoutTransaction();
      cancelTailSettle();
      scheduler.cancel();
      apply({ type: "reset_session", sessionKey, revision: semanticRevision });
      readingAnchorRef.current = null;
      if (!disabledRef.current) scheduler.request("tail");
      return;
    }

    if (stateRef.current.semanticRevision === semanticRevision) return;
    const wasFollowing = stateRef.current.followsTail;
    apply({ type: "semantic_revision", revision: semanticRevision });
    if (!disabledRef.current) scheduler.request(wasFollowing ? "semantic_tail" : "anchor");
  }, [abortLayoutTransaction, apply, cancelTailSettle, scheduler, semanticRevision, sessionKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `disabled` rebinds a chat that mounted while disabled.
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const preserveReaderAnchor = (event: Event) => {
      const scroller = scrollerRef.current;
      const source = event.target;
      if (
        !scroller ||
        disabledRef.current ||
        stateRef.current.followsTail ||
        !(source instanceof HTMLElement) ||
        !content.contains(source)
      ) {
        return;
      }
      const preview = source.closest<HTMLElement>("[data-work-preview-id]");
      if (!preview || !content.contains(preview)) return;
      const downstreamAnchor = captureDownstreamReadingAnchor(scroller, content, preview);
      const currentReader = readingAnchorRef.current?.element;
      const visibleCurrentReader =
        currentReader && !preview.contains(currentReader) && isVisibleReadingAnchor(currentReader, scroller, content)
          ? readingAnchor(currentReader, scroller)
          : null;
      const visibleSource = isVisibleReadingAnchor(source, scroller, content) ? readingAnchor(source, scroller) : null;
      const anchor = downstreamAnchor ?? visibleCurrentReader ?? visibleSource;
      if (anchor && !layoutTransactionRef.current) layoutTransactionRef.current = anchor;
    };
    content.addEventListener(CHAT_WORK_PREVIEW_LAYOUT_WILL_CHANGE_EVENT, preserveReaderAnchor);
    return () => content.removeEventListener(CHAT_WORK_PREVIEW_LAYOUT_WILL_CHANGE_EVENT, preserveReaderAnchor);
  }, [contentRef, scrollerRef, disabled]);

  // A reader opening or closing a disclosure ("Behind the scenes", a tool or
  // sub-agent card) is reading right there: its trigger stays where they
  // tapped it and the details unfold below it. Pinning the latest message, or
  // the row below the card, instead grew the details upward and pushed the
  // trigger off the screen. This listener sits below React's root one, so it
  // runs before the toggle renders and reads the trigger's place before it
  // moves; it takes precedence over the Work Preview's layout signal. A tap on
  // the chevron targets an SVG node, so the target is matched as an Element.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `disabled` rebinds a chat that mounted while disabled.
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const holdToggledDisclosure = (event: MouseEvent) => {
      const scroller = scrollerRef.current;
      const trigger =
        event.target instanceof Element ? event.target.closest<HTMLElement>(DISCLOSURE_TRIGGER_SELECTOR) : null;
      if (!scroller || disabledRef.current || !trigger || !isVisibleReadingAnchor(trigger, scroller, content)) return;
      programmaticFollowUntilRef.current = 0;
      cancelTailSettle();
      scheduler.cancel();
      apply({ type: "pause" });
      readingAnchorRef.current = null;
      layoutTransactionRef.current = readingAnchor(trigger, scroller);
      // A toggle that changes no size still releases the held place on the next frame.
      scheduler.request("anchor");
    };
    content.addEventListener("click", holdToggledDisclosure);
    return () => content.removeEventListener("click", holdToggledDisclosure);
  }, [apply, cancelTailSettle, contentRef, scheduler, scrollerRef, disabled]);

  // The viewport changes size without any content change: a phone keyboard,
  // the tab-bar reserve returning after send, a running-status strip, or a
  // growing composer. A shrink leaves scrollTop where it was, so without this
  // the reader silently drifts off the tail and the next scroll event reads
  // that drift as a choice to leave live. The observer fires after layout and
  // before paint, so the correction runs right there: a grown row, a loaded
  // image or a folded group never paints one frame displaced.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `disabled` rebinds a chat that mounted while disabled.
  useLayoutEffect(() => {
    const content = contentRef.current;
    const scroller = scrollerRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (disabledRef.current) return;
      scheduler.flush(stateRef.current.followsTail ? "tail" : "anchor");
    });
    observer.observe(content);
    if (scroller) observer.observe(scroller);
    return () => observer.disconnect();
  }, [contentRef, scheduler, scrollerRef, disabled]);

  // The keyboard, Safari's toolbar, and a rotation change what the phone shows
  // without always resizing the chat's own box, so the visual viewport is a
  // resize source of its own while the reader follows the latest message.
  //
  // A real window resize — a rotation, folding or unfolding an iPhone Duo, a
  // Split View drag — also re-wraps every row, and the virtualized transcript
  // corrects its own offsets for rows above the view as they re-measure. That
  // can move the view UP with nobody touching it, which `handleScroll` would
  // otherwise read as the reader leaving live ("Jump to latest" after a fold).
  // So for a short window after the resize, scrolls the reader did not make
  // are the layout's, and the chat stays pinned to the latest message.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const viewport = window.visualViewport;
    const repin = () => {
      if (disabledRef.current || !stateRef.current.followsTail || isReaderActive()) return;
      viewportResizeUntilRef.current = performance.now() + CHAT_TAIL_SETTLE_WINDOW_MS;
      scheduler.request("tail");
    };
    viewport?.addEventListener("resize", repin);
    window.addEventListener("resize", repin);
    return () => {
      viewport?.removeEventListener("resize", repin);
      window.removeEventListener("resize", repin);
    };
  }, [isReaderActive, scheduler]);

  // Only the reader's own hands can take the chat off the latest message. A
  // finger on the glass (and its momentum), a wheel, a scrollbar drag, or a
  // key closes the settle window at once and keeps it shut while active.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `disabled` rebinds a chat that mounted while disabled.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const holdFor = (ms: number) => {
      readerActiveUntilRef.current = Math.max(readerActiveUntilRef.current, performance.now() + ms);
      cancelTailSettle();
    };
    const touchStart = () => {
      readerTouchingRef.current = true;
      cancelTailSettle();
    };
    const touchEnd = () => {
      readerTouchingRef.current = false;
      holdFor(READER_MOMENTUM_MS);
    };
    const pointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "touch") holdFor(READER_WHEEL_OR_KEY_MS);
    };
    const wheelOrKey = () => holdFor(READER_WHEEL_OR_KEY_MS);
    scroller.addEventListener("touchstart", touchStart, { passive: true });
    scroller.addEventListener("touchend", touchEnd, { passive: true });
    scroller.addEventListener("touchcancel", touchEnd, { passive: true });
    scroller.addEventListener("pointerdown", pointerDown, { passive: true });
    scroller.addEventListener("wheel", wheelOrKey, { passive: true });
    scroller.addEventListener("keydown", wheelOrKey);
    return () => {
      scroller.removeEventListener("touchstart", touchStart);
      scroller.removeEventListener("touchend", touchEnd);
      scroller.removeEventListener("touchcancel", touchEnd);
      scroller.removeEventListener("pointerdown", pointerDown);
      scroller.removeEventListener("wheel", wheelOrKey);
      scroller.removeEventListener("keydown", wheelOrKey);
    };
  }, [cancelTailSettle, scrollerRef, disabled]);

  useEffect(
    () => () => {
      historyRecoveryPendingRef.current = false;
      abortLayoutTransaction();
      cancelTailSettle();
      readingAnchorRef.current = null;
      scheduler.cancel();
    },
    [abortLayoutTransaction, cancelTailSettle, scheduler],
  );

  const handleScroll = useCallback(
    (scroller: HTMLDivElement, pauseForReaderIntent = false): boolean => {
      const previousScrollTop = lastScrollTopRef.current;
      lastScrollTopRef.current = scroller.scrollTop;
      if (disabledRef.current || historyRecoveryPendingRef.current || layoutTransactionRef.current) {
        return stateRef.current.followsTail;
      }
      const withinTail = isWithinChatTail(scroller);
      const now = performance.now();
      // Layout never moves the view up: a shrinking viewport or growing content
      // leaves scrollTop where it was, and a clamp lands on the bottom. So a
      // scroll that moved up is always someone scrolling (a finger, the
      // scrollbar, the keyboard, a status-bar tap, assistive tech), even with
      // no gesture event we can see, and it is never treated as settling.
      const movedUp = scroller.scrollTop < previousScrollTop - CHAT_TAIL_SETTLED_PX;
      // Any other scroll event inside the settle window that the reader did not
      // make is the layout or the engine moving the view (a shrinking viewport,
      // a short landing reported late); it is never the reader leaving live.
      const settlingWithoutReader = !movedUp && now <= tailSettleUntilRef.current && !isReaderActive();
      // Right after a window resize, even a scroll up is the re-wrap's (see the
      // viewport effect) — unless the reader's hands are on the chat.
      const resizingWithoutReader =
        stateRef.current.followsTail && now <= viewportResizeUntilRef.current && !isReaderActive();
      const guardedProgrammaticScroll =
        !pauseForReaderIntent &&
        !withinTail &&
        (now < programmaticFollowUntilRef.current ||
          settlingWithoutReader ||
          resizingWithoutReader ||
          isApproachingChatTail({
            followsTail: stateRef.current.followsTail,
            previousScrollTop,
            scrollTop: scroller.scrollTop,
          }));
      const readerChoseHistory = pauseForReaderIntent || (!withinTail && !guardedProgrammaticScroll);
      if (readerChoseHistory) scheduler.cancel();
      if (!guardedProgrammaticScroll) {
        programmaticFollowUntilRef.current = 0;
        apply(pauseForReaderIntent ? { type: "pause" } : { type: "scroll", isWithinTail: withinTail });
      }
      readingAnchorRef.current = readerChoseHistory ? captureReadingAnchor(scroller, contentRef.current) : null;
      if (readerChoseHistory || (movedUp && !resizingWithoutReader)) cancelTailSettle();
      else if (resizingWithoutReader && !withinTail) scheduler.request("tail");
      else if (settlingWithoutReader && now >= programmaticFollowUntilRef.current) requestTailSettleCheck();
      return withinTail;
    },
    [apply, cancelTailSettle, contentRef, isReaderActive, requestTailSettleCheck, scheduler],
  );

  const pauseFollowing = useCallback(() => {
    programmaticFollowUntilRef.current = 0;
    abortLayoutTransaction();
    cancelTailSettle();
    scheduler.cancel();
    apply({ type: "pause" });
    const scroller = scrollerRef.current;
    if (scroller) readingAnchorRef.current = captureReadingAnchor(scroller, contentRef.current);
  }, [abortLayoutTransaction, apply, cancelTailSettle, contentRef, scheduler, scrollerRef]);

  const cancelProgrammaticFollow = useCallback(() => {
    programmaticFollowUntilRef.current = 0;
    historyRecoveryPendingRef.current = false;
    abortLayoutTransaction();
    cancelTailSettle();
    scheduler.cancel();
  }, [abortLayoutTransaction, cancelTailSettle, scheduler]);

  const backToLive = useCallback(() => {
    // Sending or tapping "Jump to latest" is the reader asking for live, so a
    // finger that just lifted off the Send button does not hold the view back.
    readerTouchingRef.current = false;
    readerActiveUntilRef.current = 0;
    apply({ type: "back_to_live" });
    readingAnchorRef.current = null;
    scheduler.request("explicit_tail");
  }, [apply, scheduler]);

  return {
    followsTail: state.followsTail,
    pendingSemanticUpdates: state.pendingSemanticUpdates,
    explicitScrollBehavior: resolveChatScrollBehavior("explicit_tail", prefersReducedMotion),
    handleScroll,
    pauseFollowing,
    cancelProgrammaticFollow,
    backToLive,
  };
}

function captureDownstreamReadingAnchor(
  scroller: HTMLDivElement,
  content: HTMLDivElement,
  preview: HTMLElement,
): ReadingAnchor | null {
  const anchors = Array.from(content.querySelectorAll<HTMLElement>(`[${CHAT_READING_ANCHOR_DATA_ATTRIBUTE}]`));
  let nearest: HTMLElement | null = null;
  let nearestDistance = Number.POSITIVE_INFINITY;
  const scrollerTop = scroller.getBoundingClientRect().top;
  for (const anchor of anchors) {
    if (
      preview.contains(anchor) ||
      (preview.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_FOLLOWING) === 0 ||
      !isVisibleReadingAnchor(anchor, scroller, content)
    ) {
      continue;
    }
    const distance = Math.abs(anchor.getBoundingClientRect().top - scrollerTop);
    if (distance < nearestDistance) {
      nearest = anchor;
      nearestDistance = distance;
    }
  }
  return nearest ? readingAnchor(nearest, scroller) : null;
}

function isVisibleReadingAnchor(element: HTMLElement, scroller: HTMLDivElement, content: HTMLDivElement): boolean {
  if (!element.isConnected || !content.contains(element) || !scroller.contains(element)) return false;
  const elementRect = element.getBoundingClientRect();
  const scrollerRect = scroller.getBoundingClientRect();
  return (
    elementRect.width > 0 &&
    elementRect.height > 0 &&
    elementRect.bottom > scrollerRect.top &&
    elementRect.top < scrollerRect.bottom
  );
}

function readingAnchor(element: HTMLElement, scroller: HTMLDivElement): ReadingAnchor {
  return {
    element,
    relativeTop: element.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
  };
}

function usePrefersReducedMotion(): boolean {
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(
    () => typeof window !== "undefined" && window.matchMedia?.(REDUCED_MOTION_QUERY).matches === true,
  );

  useEffect(() => {
    const media = window.matchMedia?.(REDUCED_MOTION_QUERY);
    if (!media) return;
    const update = () => setPrefersReducedMotion(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  return prefersReducedMotion;
}

function captureReadingAnchor(scroller: HTMLDivElement, content: HTMLDivElement | null): ReadingAnchor | null {
  const scrollerRect = scroller.getBoundingClientRect();
  const nearbyCheckpoint = checkpointNearestReadingOrigin(scroller, scrollerRect);
  if (nearbyCheckpoint) {
    return {
      element: nearbyCheckpoint,
      relativeTop: nearbyCheckpoint.getBoundingClientRect().top - scrollerRect.top,
    };
  }
  const contentRect = content?.getBoundingClientRect();
  const contentCenterX = contentRect
    ? contentRect.left + contentRect.width / 2
    : scrollerRect.left + scrollerRect.width / 2;
  const pointX = Math.min(scrollerRect.right - 1, Math.max(scrollerRect.left + 1, contentCenterX));
  const pointY = Math.min(scrollerRect.bottom - 1, scrollerRect.top + 1);
  const pointElement = document.elementFromPoint(pointX, pointY);
  const stableOwner =
    pointElement instanceof HTMLElement ? pointElement.closest<HTMLElement>(STABLE_CHAT_ANCHOR_SELECTOR) : null;
  const element =
    stableOwner && stableOwner !== scroller && scroller.contains(stableOwner)
      ? stableOwner
      : fallbackReadingAnchor(scroller, scrollerRect.top);
  return element ? { element, relativeTop: element.getBoundingClientRect().top - scrollerRect.top } : null;
}

function checkpointNearestReadingOrigin(scroller: HTMLDivElement, scrollerRect: DOMRect): HTMLElement | null {
  const checkpoints = Array.from(scroller.querySelectorAll<HTMLElement>("[data-chat-checkpoint-id]"));
  const selectedIndex = selectReadingCheckpointIndex(
    checkpoints.map((checkpoint) => checkpoint.getBoundingClientRect().top - scrollerRect.top),
    scrollerRect.height,
  );
  return selectedIndex === null ? null : (checkpoints[selectedIndex] ?? null);
}

function fallbackReadingAnchor(scroller: HTMLDivElement, viewportTop: number): HTMLElement | null {
  const checkpoints = scroller.querySelectorAll<HTMLElement>("[data-chat-checkpoint-id]");
  let nearest: HTMLElement | null = null;
  for (const checkpoint of checkpoints) {
    const top = checkpoint.getBoundingClientRect().top;
    if (top <= viewportTop + 1) nearest = checkpoint;
    else if (!nearest) return checkpoint;
    else break;
  }
  return nearest;
}
