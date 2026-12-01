import { type RefObject, useEffect, useState } from "react";

const KEYBOARD_SHRINK_THRESHOLD = 80;

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

export interface MobileKeyboardState {
  keyboardOpen: boolean;
  overlap: number;
}

const CLOSED: MobileKeyboardState = { keyboardOpen: false, overlap: 0 };
const VIEWPORT_EPSILON = 1;
const VIEWPORT_SCALE_EPSILON = 0.01;
/** A scrollbar gutter is a legitimate few pixels; a stale rotation is hundreds. */
const LAYOUT_HEIGHT_TOLERANCE = 40;
/** iOS parks `requestAnimationFrame` during the rotation animation. */
const FRAME_FALLBACK_MS = 250;
/** Longer than the keyboard's slide in or out, so the last frame reads it at rest. */
const KEYBOARD_FOLLOW_MS = 1000;

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target.tagName === "TEXTAREA") return true;
  if (target.tagName !== "INPUT") return false;
  return !NON_TEXT_INPUT_TYPES.has((target as HTMLInputElement).type);
}

/**
 * Whether `innerHeight - visualViewport.height - offsetTop` is arithmetic or
 * noise. The identity holds only at scale 1 and only while `innerHeight` still
 * describes the current layout viewport; a pinch-zoom breaks the first, and a
 * device rotation breaks the second, because WebKit can report the pre-rotation
 * `innerHeight` for several frames. Either way the difference is a large
 * positive number that reads exactly like a keyboard, so the caller has to be
 * told to reset rather than handed a plausible-looking overlap.
 */
export function isTrustworthyViewportReading(input: {
  scale: number;
  innerHeight: number;
  layoutHeight: number;
}): boolean {
  if (!Number.isFinite(input.scale) || Math.abs(input.scale - 1) > VIEWPORT_SCALE_EPSILON) return false;
  if (!Number.isFinite(input.innerHeight) || !Number.isFinite(input.layoutHeight)) return false;
  if (input.layoutHeight <= 0) return true;
  return Math.abs(input.innerHeight - input.layoutHeight) <= LAYOUT_HEIGHT_TOLERANCE;
}

/**
 * Standalone PWAs shrink the layout viewport together with `visualViewport`, so
 * the Safari-tab overlap reads ~0 there; an editable focus plus a viewport
 * shrink against the last keyboard-free height covers both modes, while
 * `overlap` keeps driving the Safari-tab lift.
 */
export function resolveMobileKeyboardState(input: {
  editableFocused: boolean;
  baselineHeight: number;
  viewportHeight: number;
  innerHeight: number;
  offsetTop: number;
  scale?: number;
  layoutHeight?: number;
}): MobileKeyboardState {
  const trustworthy = isTrustworthyViewportReading({
    scale: input.scale ?? 1,
    innerHeight: input.innerHeight,
    layoutHeight: input.layoutHeight ?? input.innerHeight,
  });
  // Untrustworthy numbers are reported as "no keyboard, no overlap" so the
  // subscribers clear their inline transform instead of pinning the composer to
  // a stale offset that nothing later contradicts.
  if (!trustworthy) return CLOSED;

  // `overlap` is obstruction, not keyboard: Safari's bottom toolbar collapses
  // and expands with no keyboard involved, and a bottom-anchored composer has
  // to clear it either way. `keyboardOpen` is the separate question of whether
  // to drop the tab-bar reserve, so the two are reported independently.
  const overlap = input.innerHeight - input.viewportHeight - input.offsetTop;
  const shrink = input.baselineHeight - input.viewportHeight;
  return {
    keyboardOpen:
      input.editableFocused && (shrink >= KEYBOARD_SHRINK_THRESHOLD || overlap >= KEYBOARD_SHRINK_THRESHOLD),
    overlap: overlap > 1 ? overlap : 0,
  };
}

/**
 * Whether the document itself has been scrolled and should be put back. The app
 * shell never scrolls the document — `body` is `overflow: hidden` and every page
 * scrolls its own pane — so a document offset on a phone is iOS revealing a
 * focused field: it lifts the whole page under the status bar, leaves a blank
 * band below that no pane can scroll away, and can outlive the keyboard. A
 * pinch-zoomed page is the exception: there the offset is the user panning.
 */
export function shouldResetDocumentScroll(input: {
  scrollY: number;
  scale: number;
  documentScrolls: boolean;
}): boolean {
  if (input.documentScrolls) return false;
  if (!Number.isFinite(input.scale) || Math.abs(input.scale - 1) > VIEWPORT_SCALE_EPSILON) return false;
  return Number.isFinite(input.scrollY) && Math.abs(input.scrollY) >= VIEWPORT_EPSILON;
}

function mobileKeyboardStateChanged(previous: MobileKeyboardState, next: MobileKeyboardState): boolean {
  return previous.keyboardOpen !== next.keyboardOpen || Math.abs(previous.overlap - next.overlap) >= VIEWPORT_EPSILON;
}

function observeMobileKeyboard(onChange: (state: MobileKeyboardState) => void): () => void {
  const viewport = window.visualViewport;
  const readHeight = () => viewport?.height ?? window.innerHeight;

  let editableFocused = isEditableElement(document.activeElement);
  let baseline = readHeight();
  let blurTimer = 0;
  let frame = 0;
  let frameFallback = 0;
  let followFrame = 0;
  let followTimer = 0;
  let followUntil = 0;
  let lastState = CLOSED;

  const update = () => {
    if (frame !== 0) {
      window.cancelAnimationFrame(frame);
      frame = 0;
    }
    window.clearTimeout(frameFallback);
    frameFallback = 0;
    // Put the document back before reading the viewport, so the overlap below
    // measures the keyboard against an unshifted page.
    if (
      shouldResetDocumentScroll({
        scrollY: window.scrollY,
        scale: viewport?.scale ?? 1,
        documentScrolls: !document.body || window.getComputedStyle?.(document.body).overflowY !== "hidden",
      })
    ) {
      window.scrollTo(0, 0);
    }
    const viewportHeight = readHeight();
    if (!editableFocused) baseline = viewportHeight;
    const next = resolveMobileKeyboardState({
      editableFocused,
      baselineHeight: baseline,
      viewportHeight,
      innerHeight: window.innerHeight,
      offsetTop: viewport?.offsetTop ?? 0,
      scale: viewport?.scale ?? 1,
      layoutHeight: document.documentElement?.clientHeight ?? window.innerHeight,
    });
    if (!mobileKeyboardStateChanged(lastState, next)) return;
    lastState = next;
    onChange(next);
  };

  // A dropped frame used to be permanent: `frame` only ever returned to 0
  // inside `update`, so a rotation that swallowed the callback left every later
  // event silently discarded. The timer is the way back out.
  const scheduleUpdate = () => {
    if (frame !== 0 || frameFallback !== 0) return;
    frame = window.requestAnimationFrame(update);
    frameFallback = window.setTimeout(update, FRAME_FALLBACK_MS);
  };

  // iOS 26 Safari can slide the keyboard in or out without one `resize` from
  // either viewport, which left the composer under the keyboard. A focus change
  // or a tap on a field is when a keyboard moves, so the viewport is read on
  // every frame until it has had time to settle. A swallowed frame is replaced
  // on the next trigger rather than awaited, and the coalesced update plus the
  // final timer still read the viewport if iOS parks frames altogether.
  const followFrames = () => {
    followFrame = 0;
    update();
    if (Date.now() < followUntil) followFrame = window.requestAnimationFrame(followFrames);
  };

  const followKeyboard = () => {
    followUntil = Date.now() + KEYBOARD_FOLLOW_MS;
    if (followFrame !== 0) window.cancelAnimationFrame(followFrame);
    followFrame = window.requestAnimationFrame(followFrames);
    scheduleUpdate();
    window.clearTimeout(followTimer);
    followTimer = window.setTimeout(update, KEYBOARD_FOLLOW_MS);
  };

  // Tapping a field that already has focus brings the keyboard back with no
  // focus event at all.
  const handlePointerUp = (event: PointerEvent) => {
    if (isEditableElement(event.target)) followKeyboard();
  };

  const handleFocusIn = (event: FocusEvent) => {
    if (!isEditableElement(event.target)) return;
    window.clearTimeout(blurTimer);
    editableFocused = true;
    followKeyboard();
  };

  const handleFocusOut = () => {
    window.clearTimeout(blurTimer);
    blurTimer = window.setTimeout(() => {
      if (isEditableElement(document.activeElement)) return;
      editableFocused = false;
      followKeyboard();
    }, 0);
  };

  scheduleUpdate();
  document.addEventListener("focusin", handleFocusIn);
  document.addEventListener("focusout", handleFocusOut);
  document.addEventListener("pointerup", handlePointerUp);
  window.addEventListener("resize", scheduleUpdate);
  window.addEventListener("scroll", scheduleUpdate, { passive: true });
  viewport?.addEventListener("resize", scheduleUpdate);
  viewport?.addEventListener("scroll", scheduleUpdate);
  return () => {
    window.clearTimeout(blurTimer);
    window.clearTimeout(frameFallback);
    window.clearTimeout(followTimer);
    if (frame !== 0) window.cancelAnimationFrame(frame);
    if (followFrame !== 0) window.cancelAnimationFrame(followFrame);
    document.removeEventListener("focusin", handleFocusIn);
    document.removeEventListener("focusout", handleFocusOut);
    document.removeEventListener("pointerup", handlePointerUp);
    window.removeEventListener("resize", scheduleUpdate);
    window.removeEventListener("scroll", scheduleUpdate);
    viewport?.removeEventListener("resize", scheduleUpdate);
    viewport?.removeEventListener("scroll", scheduleUpdate);
  };
}

type MobileKeyboardSubscriber = (state: MobileKeyboardState) => void;

const mobileKeyboardSubscribers = new Set<MobileKeyboardSubscriber>();
let sharedMobileKeyboardState = CLOSED;
let stopSharedMobileKeyboardObserver: (() => void) | null = null;

function publishMobileKeyboardState(next: MobileKeyboardState): void {
  if (!mobileKeyboardStateChanged(sharedMobileKeyboardState, next)) return;
  sharedMobileKeyboardState = next;
  for (const subscriber of mobileKeyboardSubscribers) subscriber(next);
}

export function subscribeMobileKeyboard(subscriber: MobileKeyboardSubscriber): () => void {
  mobileKeyboardSubscribers.add(subscriber);
  subscriber(sharedMobileKeyboardState);
  stopSharedMobileKeyboardObserver ??= observeMobileKeyboard(publishMobileKeyboardState);

  return () => {
    mobileKeyboardSubscribers.delete(subscriber);
    if (mobileKeyboardSubscribers.size > 0) return;

    stopSharedMobileKeyboardObserver?.();
    stopSharedMobileKeyboardObserver = null;
    sharedMobileKeyboardState = CLOSED;
  };
}

export function useMobileKeyboard(enabled: boolean): MobileKeyboardState {
  const [state, setState] = useState<MobileKeyboardState>(CLOSED);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      setState(CLOSED);
      return;
    }

    return subscribeMobileKeyboard((next) => {
      setState((previous) => (mobileKeyboardStateChanged(previous, next) ? next : previous));
    });
  }, [enabled]);

  return state;
}

export function useMobileKeyboardOpen(enabled: boolean): boolean {
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      setKeyboardOpen(false);
      return;
    }

    return subscribeMobileKeyboard((next) => {
      setKeyboardOpen((previous) => (previous === next.keyboardOpen ? previous : next.keyboardOpen));
    });
  }, [enabled]);

  return keyboardOpen;
}

/**
 * Keeps high-frequency viewport offsets out of React by writing the transform
 * to the fixed element once per animation frame.
 */
export function useMobileKeyboardTransform(
  enabled: boolean,
  elementRef: RefObject<HTMLElement | null>,
  hideWhenOpen = false,
): boolean {
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  useEffect(() => {
    const element = elementRef.current;
    if (!enabled || typeof window === "undefined" || !element) {
      if (element) element.style.transform = "";
      setKeyboardOpen(false);
      return;
    }

    const unsubscribe = subscribeMobileKeyboard((next) => {
      element.style.transform =
        hideWhenOpen && next.keyboardOpen
          ? "translateY(150%)"
          : next.overlap > 0
            ? `translateY(-${next.overlap}px)`
            : "";
      setKeyboardOpen((previous) => (previous === next.keyboardOpen ? previous : next.keyboardOpen));
    });
    return () => {
      unsubscribe();
      element.style.transform = "";
    };
  }, [elementRef, enabled, hideWhenOpen]);

  return keyboardOpen;
}
