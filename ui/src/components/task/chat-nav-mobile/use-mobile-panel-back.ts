import { type RefObject, useCallback, useLayoutEffect, useRef } from "react";
import { leaveMobileSurface, popMobileSurface } from "@/hooks/use-mobile-edge-swipe-back";

interface MobilePanelBackOptions {
  isMobile: boolean;
  isSplitOpen: boolean;
  isPreview: boolean;
  /** react-router's last navigation type; a POP is history being replayed. */
  navigationType: "POP" | "PUSH" | "REPLACE";
  /** Whether the URL already says Preview; the page's own mode can run ahead of it. */
  routeIsPreview: boolean;
  /** Asked before anything animates: a refused Video Studio flush must not move the panel. */
  canLeave: () => Promise<boolean>;
  hideSplit: () => void | Promise<void>;
  setFullscreen: (open: boolean) => void;
}

export interface MobilePanelBack {
  /** Remembers what opened the panel so focus can go back to it. */
  captureTrigger: () => void;
  /** Arms the focus restore for the close that is about to happen. */
  armTriggerRestore: () => void;
  /** The panel's own back button, focused when a pushed panel opens. */
  backRef: RefObject<HTMLButtonElement | null>;
  /** Leaves the panel the way the edge swipe does. */
  onBack: () => void;
  /** Leaving fullscreen Preview also leaves the panel on a phone. */
  onCloseFullscreen: () => void;
}

/**
 * A panel chosen from a sheet (the phone chat menu) is opened by a row that is
 * gone once the sheet closes; the button that opened the sheet gets focus back.
 */
function sheetOpener(active: HTMLElement): HTMLElement | null {
  const sheet = active.closest<HTMLElement>('[role="dialog"]');
  if (!sheet?.id) return null;
  return document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(sheet.id)}"]`);
}

/**
 * Focus and back behavior of a chat panel opened as a pushed page on a phone.
 * It lives outside the page because the two halves have to agree: the launcher
 * that opened the panel gets focus back only once the panel is really gone, and
 * the arrow inside the panel has to leave the same way the swipe does.
 */
export function useMobilePanelBack({
  isMobile,
  isSplitOpen,
  routeIsPreview,
  isPreview,
  navigationType,
  canLeave,
  hideSplit,
  setFullscreen,
}: MobilePanelBackOptions): MobilePanelBack {
  const triggerRef = useRef<HTMLElement | null>(null);
  const restoreRef = useRef(false);
  const backRef = useRef<HTMLButtonElement | null>(null);
  const previewDecidedRef = useRef(false);
  const previewFullscreenOpenedRef = useRef(false);

  const captureTrigger = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) triggerRef.current = sheetOpener(active) ?? active;
  }, []);

  const armTriggerRestore = useCallback(() => {
    restoreRef.current = true;
  }, []);

  // Hand focus back to the launcher only once the panel is really gone: a close
  // that comes from the pop animation lands outside React's event flow, and a
  // frame-timed focus there can run while the launcher is still hidden.
  useLayoutEffect(() => {
    if (isSplitOpen || !restoreRef.current) return;
    restoreRef.current = false;
    triggerRef.current?.focus();
  }, [isSplitOpen]);

  useLayoutEffect(() => {
    if (!isMobile || !isSplitOpen || isPreview) return;
    window.requestAnimationFrame(() => backRef.current?.focus());
  }, [isMobile, isSplitOpen, isPreview]);

  // Fullscreen follows the navigation that opened Preview, never the URL alone.
  // A POP is history being replayed — a back press, or a cold load — and must
  // leave fullscreen closed, or the press re-opens exactly what it just closed.
  // A PUSH or REPLACE is someone choosing Preview, from this page or another
  // one, and still goes fullscreen.
  useLayoutEffect(() => {
    if (!isMobile || !isPreview) {
      previewDecidedRef.current = false;
      // Fullscreen was ours to open, so it is ours to close. The flag lives in
      // a store that outlives this component, and while it is set the page's
      // only back gesture stays disabled — so dropping the ref alone left a
      // phone with no way back until the next full reload.
      if (previewFullscreenOpenedRef.current) {
        previewFullscreenOpenedRef.current = false;
        setFullscreen(false);
      }
      return;
    }
    if (previewDecidedRef.current) return;
    previewDecidedRef.current = true;
    // Who turned Preview on: history, or the reader. The page flips mode inside
    // the click handler, a render before the router reports the REPLACE that
    // did it — so `navigationType` alone reads a tap as the previous POP and
    // never goes full-screen. The URL settles it: history replay changes the
    // URL first and the page's mode follows it, while a tap changes the mode
    // before the URL.
    if (navigationType === "POP" && routeIsPreview) return;
    previewFullscreenOpenedRef.current = true;
    setFullscreen(true);
  }, [isMobile, isPreview, navigationType, routeIsPreview, setFullscreen]);

  const onBack = useCallback(() => {
    const panel = document.querySelector<HTMLElement>('[data-exclusive-panel="true"]');
    void leaveMobileSurface({
      node: panel,
      canLeave,
      animate: (done) => popMobileSurface(panel, done),
      hide: hideSplit,
    });
  }, [canLeave, hideSplit]);

  const onCloseFullscreen = useCallback(() => {
    setFullscreen(false);
    if (isMobile) void hideSplit();
  }, [hideSplit, isMobile, setFullscreen]);

  return { captureTrigger, armTriggerRestore, backRef, onBack, onCloseFullscreen };
}
