import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { isPreviewScrolledMessage } from "../lib/preview-comment-anchor";

export const PREVIEW_CHROME_IDLE_MS = 6000;

const OPEN_POPOVER_SELECTOR = "[data-radix-popper-content-wrapper]";

export const PREVIEW_CHROME_SELECTOR = "[data-preview-chrome]";

function hasOpenHeaderPopover(): boolean {
  if (typeof document === "undefined") return false;
  for (const wrapper of document.querySelectorAll(OPEN_POPOVER_SELECTOR)) {
    if (wrapper.querySelector('[role="tooltip"]') === null) return true;
  }
  return false;
}

function isFocusWithinChrome(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement;
  if (!(active instanceof Element) || active.closest(PREVIEW_CHROME_SELECTOR) === null) return false;
  // Only a real keyboard focus pins the chrome. The overlay programmatically
  // focuses the close button on mount; that is not :focus-visible, so an
  // untouched preview still auto-hides.
  return active.matches(":focus-visible");
}

export interface PreviewChromePinInputs {
  hoveringChrome: boolean;
  focusWithinChrome: boolean;
  isCommentMode: boolean;
  hasOpenPopover: boolean;
}

export function isPreviewChromePinned({
  hoveringChrome,
  focusWithinChrome,
  isCommentMode,
  hasOpenPopover,
}: PreviewChromePinInputs): boolean {
  return hoveringChrome || focusWithinChrome || isCommentMode || hasOpenPopover;
}

export function isPreviewScrollAdvance(lastScrollTop: number | null, nextScrollTop: number): boolean {
  return nextScrollTop > 0 && nextScrollTop !== lastScrollTop;
}

export function focusPinsChrome(hasInteracted: boolean, focusVisibleWithinChrome: boolean): boolean {
  return hasInteracted && focusVisibleWithinChrome;
}

export function isMessageFromIframe(
  iframeWindow: Window | null | undefined,
  source: MessageEventSource | null,
): boolean {
  return iframeWindow != null && source === iframeWindow;
}

interface UsePreviewChromeAutohideOptions {
  isCommentMode: boolean;
  iframeRef?: RefObject<HTMLIFrameElement | null>;
  idleMs?: number;
}

interface UsePreviewChromeAutohideResult {
  chromeVisible: boolean;
  reveal: () => void;
  onChromePointerEnter: () => void;
  onChromePointerLeave: () => void;
}

export function usePreviewChromeAutohide({
  isCommentMode,
  iframeRef,
  idleMs = PREVIEW_CHROME_IDLE_MS,
}: UsePreviewChromeAutohideOptions): UsePreviewChromeAutohideResult {
  const [chromeVisible, setChromeVisible] = useState(true);
  const hoveringRef = useRef(false);
  const commentModeRef = useRef(isCommentMode);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastScrollTopRef = useRef<number | null>(null);
  const interactedRef = useRef(false);
  commentModeRef.current = isCommentMode;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    clearTimer();
    setChromeVisible(false);
    // Return focus to the parent so a later click into the preview re-fires the
    // window blur that reveals the chrome (otherwise only the first click would).
    if (iframeRef?.current && document.activeElement === iframeRef.current) iframeRef.current.blur();
  }, [clearTimer, iframeRef]);

  const isPinned = useCallback(
    () =>
      isPreviewChromePinned({
        hoveringChrome: hoveringRef.current,
        focusWithinChrome: focusPinsChrome(interactedRef.current, isFocusWithinChrome()),
        isCommentMode: commentModeRef.current,
        hasOpenPopover: hasOpenHeaderPopover(),
      }),
    [],
  );

  const scheduleHide = useCallback(() => {
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (isPinned()) {
        scheduleHide();
        return;
      }
      hide();
    }, idleMs);
  }, [clearTimer, hide, idleMs, isPinned]);

  const reveal = useCallback(() => {
    setChromeVisible(true);
    scheduleHide();
  }, [scheduleHide]);

  const onChromePointerEnter = useCallback(() => {
    hoveringRef.current = true;
    reveal();
  }, [reveal]);

  const onChromePointerLeave = useCallback(() => {
    hoveringRef.current = false;
    scheduleHide();
  }, [scheduleHide]);

  useEffect(() => {
    scheduleHide();
    return clearTimer;
  }, [scheduleHide, clearTimer]);

  // The overlay auto-focuses its close button on mount. That focus can look
  // keyboard-driven (:focus-visible stays true after a keyboard-activated open),
  // so gate the focus pin on a real post-mount interaction — the mount autofocus
  // never counts, a later Tab/click does.
  useEffect(() => {
    const arm = () => {
      interactedRef.current = true;
    };
    window.addEventListener("keydown", arm, { capture: true });
    window.addEventListener("pointerdown", arm, { capture: true });
    return () => {
      window.removeEventListener("keydown", arm, { capture: true });
      window.removeEventListener("pointerdown", arm, { capture: true });
    };
  }, []);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      // Only our fullscreen iframe's scroll counts — the split-view preview
      // stays mounted behind the overlay and posts the same message type. Fail
      // closed (no iframe → ignore) so a non-HTML preview can't be hijacked.
      if (!isMessageFromIframe(iframeRef?.current?.contentWindow, event.source)) return;
      if (!isPreviewScrolledMessage(event.data)) return;
      const nextTop = event.data.scrollTop;
      const advanced = isPreviewScrollAdvance(lastScrollTopRef.current, nextTop);
      lastScrollTopRef.current = nextTop;
      if (!advanced || isPinned()) return;
      hide();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [hide, isPinned, iframeRef]);

  useEffect(() => {
    let focusCheck: ReturnType<typeof setTimeout> | null = null;
    const onBlur = () => {
      if (focusCheck !== null) clearTimeout(focusCheck);
      focusCheck = setTimeout(() => {
        if (iframeRef?.current && document.activeElement === iframeRef.current) reveal();
      }, 0);
    };
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("blur", onBlur);
      if (focusCheck !== null) clearTimeout(focusCheck);
    };
  }, [reveal, iframeRef]);

  return { chromeVisible, reveal, onChromePointerEnter, onChromePointerLeave };
}
