import {
  type FocusEvent as ReactFocusEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

/** Grace window after a picker drawer closes, before a blur may collapse. */
export const DRAWER_CLOSE_GRACE_MS = 500;

export interface MobileComposerCollapse {
  collapsed: boolean;
  focused: boolean;
  setCollapsed: (collapsed: boolean) => void;
  onFocus: (event: ReactFocusEvent<HTMLElement>) => void;
  onBlur: (event: ReactFocusEvent<HTMLElement>) => void;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
}

/**
 * Collapse state of a mobile composer: a pill until the writing surface takes
 * focus, back to a pill when focus leaves it for good. Leaving for a picker
 * drawer does not count — drawers animate out over ~260ms, and without the grace
 * window the composer blinks back to its pill on the way out of one.
 */
export function useMobileComposerCollapse({
  enabled,
  drawerOpen,
  focusEditor,
}: {
  enabled: boolean;
  drawerOpen: boolean;
  focusEditor: () => void;
}): MobileComposerCollapse {
  const [collapsed, setCollapsed] = useState(true);
  const [focused, setFocused] = useState(false);
  const drawerOpenRef = useRef(drawerOpen);
  const prevDrawerOpenRef = useRef(false);
  const drawerClosedAtRef = useRef(0);
  const blurRafRef = useRef<number | null>(null);

  useEffect(() => {
    if (prevDrawerOpenRef.current && !drawerOpen) drawerClosedAtRef.current = performance.now();
    prevDrawerOpenRef.current = drawerOpen;
    drawerOpenRef.current = drawerOpen;
  }, [drawerOpen]);

  useEffect(
    () => () => {
      if (blurRafRef.current === null) return;
      window.cancelAnimationFrame(blurRafRef.current);
      blurRafRef.current = null;
    },
    [],
  );

  const onFocus = useCallback(
    (event: ReactFocusEvent<HTMLElement>) => {
      if (blurRafRef.current !== null) {
        window.cancelAnimationFrame(blurRafRef.current);
        blurRafRef.current = null;
      }
      // A tapped button or link takes focus before its click lands; expanding then would move it
      // out from under the finger and the click would miss.
      const onControl = Boolean((event.target as HTMLElement | null)?.closest("button,a[href]"));
      if (!onControl) setFocused(true);
      if (!enabled || onControl) return;
      setCollapsed(false);
    },
    [enabled],
  );

  const onBlur = useCallback(
    (event: ReactFocusEvent<HTMLElement>) => {
      const container = event.currentTarget;
      if (blurRafRef.current !== null) window.cancelAnimationFrame(blurRafRef.current);
      blurRafRef.current = window.requestAnimationFrame(() => {
        blurRafRef.current = null;
        if (container.contains(window.document.activeElement)) return;
        if (drawerOpenRef.current) return;
        if (performance.now() - drawerClosedAtRef.current < DRAWER_CLOSE_GRACE_MS) return;
        if (window.document.querySelector("[data-radix-popper-content-wrapper],[data-slot='drawer-content']")) return;
        setFocused(false);
        if (!enabled) return;
        setCollapsed(true);
      });
    },
    [enabled],
  );

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (!enabled || !collapsed) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("button,a[href],input,textarea,select,[role='button'],[contenteditable]")) return;
      event.preventDefault();
      focusEditor();
    },
    [collapsed, enabled, focusEditor],
  );

  return { collapsed, focused, setCollapsed, onFocus, onBlur, onPointerDown };
}
