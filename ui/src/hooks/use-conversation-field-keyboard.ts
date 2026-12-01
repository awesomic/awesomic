import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { isWithinChatTail } from "../lib/chat-tail-follow";
import { type MobileKeyboardState, subscribeMobileKeyboard, useMobileKeyboardOpen } from "./use-mobile-keyboard";

/**
 * Marks the chat transcript's scroller. A field inside it — the open question's
 * reply box — owns the phone keyboard differently from the composer: the
 * composer steps aside and the transcript makes room for the keyboard itself.
 */
export const CONVERSATION_KEYBOARD_SCOPE_ATTRIBUTE = "data-conversation-keyboard-scope";

/**
 * The block revealed together with a focused field, so a question's options and
 * its Submit button stay reachable rather than only the text box.
 */
export const KEYBOARD_REVEAL_BLOCK_SELECTOR = "[data-question-id]";

/** Room left between the revealed block and the keyboard's top edge. */
const KEYBOARD_REVEAL_MARGIN_PX = 12;

export function isConversationField(element: Element | null): boolean {
  return Boolean(element?.closest(`[${CONVERSATION_KEYBOARD_SCOPE_ATTRIBUTE}]`));
}

/**
 * How far the transcript must scroll down so `block` ends above the keyboard.
 * A block taller than the visible band never pushes the focused field's top
 * out of view: the field the person is typing into wins over the block's foot.
 * Never scrolls up — a block already in view stays where it is.
 */
export function keyboardRevealScrollDelta(input: {
  blockBottom: number;
  fieldTop: number;
  visibleTop: number;
  visibleBottom: number;
  margin?: number;
}): number {
  const margin = input.margin ?? KEYBOARD_REVEAL_MARGIN_PX;
  const values = [input.blockBottom, input.fieldTop, input.visibleTop, input.visibleBottom];
  if (!values.every(Number.isFinite)) return 0;
  const toRevealBlock = input.blockBottom - (input.visibleBottom - margin);
  if (toRevealBlock <= 0) return 0;
  const fieldHeadroom = input.fieldTop - (input.visibleTop + margin);
  return Math.max(0, Math.min(toRevealBlock, fieldHeadroom));
}

/**
 * The transcript's own visible top: its box, plus the inset a floating phone
 * header reserves as scroll padding, and never above the visual viewport.
 */
export function conversationVisibleTop(input: {
  scrollerTop: number;
  scrollPaddingTop: number;
  viewportOffsetTop: number;
}): number {
  const inset = Number.isFinite(input.scrollPaddingTop) ? input.scrollPaddingTop : 0;
  return Math.max(input.scrollerTop + inset, input.viewportOffsetTop);
}

/** Longer than the keyboard's slide in or out, so the last reveal reads it at rest. */
const KEYBOARD_REVEAL_FOLLOW_MS = 1000;
/** iOS parks `requestAnimationFrame` during a rotation; the timer is the way back out. */
const REVEAL_FRAME_FALLBACK_MS = 250;

type FocusSubscriber = (focused: boolean) => void;

const focusSubscribers = new Set<FocusSubscriber>();
let sharedFocused = false;
let stopFocusObserver: (() => void) | null = null;

/**
 * One document listener and one deferred read for every subscriber, so the
 * transcript and the composer footer learn about a focus change in the same
 * React commit rather than one timer apart.
 */
function observeConversationFocus(): () => void {
  let timer = 0;
  const read = () => {
    window.clearTimeout(timer);
    const next = isConversationField(document.activeElement);
    if (next === sharedFocused) return;
    sharedFocused = next;
    for (const subscriber of focusSubscribers) subscriber(next);
  };
  // `focusout` fires before the next element takes focus; read once it has.
  const handleFocusOut = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(read, 0);
  };
  sharedFocused = isConversationField(document.activeElement);
  document.addEventListener("focusin", read);
  document.addEventListener("focusout", handleFocusOut);
  return () => {
    window.clearTimeout(timer);
    document.removeEventListener("focusin", read);
    document.removeEventListener("focusout", handleFocusOut);
  };
}

function useConversationFieldFocused(enabled: boolean): boolean {
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!enabled || typeof document === "undefined") {
      setFocused(false);
      return;
    }
    stopFocusObserver ??= observeConversationFocus();
    focusSubscribers.add(setFocused);
    setFocused(sharedFocused);
    return () => {
      focusSubscribers.delete(setFocused);
      if (focusSubscribers.size > 0) return;
      stopFocusObserver?.();
      stopFocusObserver = null;
      sharedFocused = false;
    };
  }, [enabled]);
  return focused;
}

/**
 * Whether the phone keyboard currently belongs to a field inside the transcript.
 * Rerenders only on that edge, never on keyboard pixels.
 */
export function useConversationFieldKeyboardActive(enabled: boolean): boolean {
  const keyboardOpen = useMobileKeyboardOpen(enabled);
  const focused = useConversationFieldFocused(enabled);
  return enabled && focused && keyboardOpen;
}

/**
 * Makes room for the keyboard inside the transcript and keeps the focused field
 * and its question block above it. A Safari tab's keyboard covers the transcript
 * without shrinking it, and the page shell resets every document scroll on a
 * phone, so the browser's own reveal is undone: the transcript reserves the
 * covered strip as bottom padding and scrolls itself. Both are written off-React,
 * once per frame, like the composer's keyboard lift.
 */
export function useConversationKeyboardRoom(enabled: boolean, scrollerRef: RefObject<HTMLElement | null>): void {
  const active = useConversationFieldKeyboardActive(enabled);
  // Whether the reader sat at the latest message while the field owned the
  // keyboard, read before the composer comes back and takes its height.
  const atTailRef = useRef(false);

  // The room goes back in the same commit that brings the composer back, so the
  // chat reads one settled layout. A reader who was at the tail stays pinned to
  // it: the returning composer and the removed padding would otherwise leave the
  // view short of the bottom, which the chat's follow logic takes for the reader
  // scrolling away from the latest message.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (active || !scroller || !scroller.style.paddingBottom) return;
    scroller.style.paddingBottom = "";
    if (atTailRef.current) scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
    atTailRef.current = false;
  }, [active, scrollerRef]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!enabled || typeof window === "undefined" || !scroller) return;

    let keyboard: MobileKeyboardState = { keyboardOpen: false, overlap: 0 };
    let frame = 0;
    let frameFallback = 0;
    let followUntil = 0;
    let focusTimer = 0;

    const owned = () => keyboard.keyboardOpen && isConversationField(document.activeElement);

    const reveal = () => {
      const field = document.activeElement;
      if (!(field instanceof HTMLElement) || !scroller.contains(field)) return;
      const block = field.closest(KEYBOARD_REVEAL_BLOCK_SELECTOR) ?? field;
      const viewport = window.visualViewport;
      const delta = keyboardRevealScrollDelta({
        blockBottom: block.getBoundingClientRect().bottom,
        fieldTop: field.getBoundingClientRect().top,
        visibleTop: conversationVisibleTop({
          scrollerTop: scroller.getBoundingClientRect().top,
          scrollPaddingTop: Number.parseFloat(window.getComputedStyle(scroller).scrollPaddingTop),
          viewportOffsetTop: viewport?.offsetTop ?? 0,
        }),
        visibleBottom: viewport ? viewport.offsetTop + viewport.height : window.innerHeight,
      });
      if (delta > 0) scroller.scrollTop += delta;
    };

    // One reveal per frame, with a timer behind the frame because iOS can
    // swallow it; while the keyboard is still moving it reads every frame.
    const runReveal = () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      window.clearTimeout(frameFallback);
      frame = 0;
      frameFallback = 0;
      if (!owned()) return;
      reveal();
      atTailRef.current = isWithinChatTail(scroller);
      if (Date.now() < followUntil) scheduleReveal();
    };
    const scheduleReveal = () => {
      if (frame !== 0 || frameFallback !== 0) return;
      frame = window.requestAnimationFrame(runReveal);
      frameFallback = window.setTimeout(runReveal, REVEAL_FRAME_FALLBACK_MS);
    };
    // A PWA shrinks both viewports together, so the overlap stays 0 and the
    // keyboard state stops changing after its open edge while the keyboard is
    // still sliding in, sometimes without one resize; follow it for a while.
    const follow = () => {
      followUntil = Date.now() + KEYBOARD_REVEAL_FOLLOW_MS;
      scheduleReveal();
    };

    // Writes the room only while a transcript field owns the keyboard; giving
    // it back is the layout effect's job, in the composer's commit.
    const apply = () => {
      if (!owned()) return;
      scroller.style.paddingBottom = keyboard.overlap > 0 ? `${keyboard.overlap}px` : "";
      follow();
    };

    // Moving focus from the composer into the card keeps the keyboard up, so
    // no keyboard event follows; the focus change itself has to re-apply.
    const handleFocusChange = () => {
      window.clearTimeout(focusTimer);
      focusTimer = window.setTimeout(apply, 0);
    };
    // Tapping a field that already has focus brings the keyboard back with no
    // focus event at all. Only that field counts: a tap on a message the reader
    // scrolled up to must not pull the view back down to the question.
    const handlePointerUp = (event: PointerEvent) => {
      const field = document.activeElement;
      if (
        event.target instanceof Element &&
        field instanceof HTMLElement &&
        scroller.contains(field) &&
        field.contains(event.target)
      ) {
        follow();
      }
    };
    const handleScroll = () => {
      if (owned()) atTailRef.current = isWithinChatTail(scroller);
    };
    // The reply box grows with what is typed; its Submit must stay in view.
    const handleInput = () => {
      if (owned()) scheduleReveal();
    };
    const unsubscribe = subscribeMobileKeyboard((next) => {
      keyboard = next;
      apply();
    });
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", apply);
    window.addEventListener("resize", apply);
    document.addEventListener("focusin", handleFocusChange);
    document.addEventListener("focusout", handleFocusChange);
    scroller.addEventListener("pointerup", handlePointerUp);
    scroller.addEventListener("input", handleInput);
    scroller.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      unsubscribe();
      viewport?.removeEventListener("resize", apply);
      window.removeEventListener("resize", apply);
      document.removeEventListener("focusin", handleFocusChange);
      document.removeEventListener("focusout", handleFocusChange);
      scroller.removeEventListener("pointerup", handlePointerUp);
      scroller.removeEventListener("input", handleInput);
      scroller.removeEventListener("scroll", handleScroll);
      window.clearTimeout(focusTimer);
      window.clearTimeout(frameFallback);
      if (frame !== 0) window.cancelAnimationFrame(frame);
      scroller.style.paddingBottom = "";
    };
  }, [enabled, scrollerRef]);
}
