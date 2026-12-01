import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import { useIsTabletCompact } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { useFinePointer } from "@/hooks/use-fine-pointer";
import { useMacTrafficLightClearanceVars } from "@/hooks/use-mac-traffic-light-clearance";
import { useMobileEdgeSwipeBack } from "@/hooks/use-mobile-edge-swipe-back";
import {
  clampPanelFraction,
  pinnedDefaultFraction,
  shouldPushPanelAsPage,
  shouldUseExclusivePanel,
  splitMinLeftPx,
} from "@/lib/split-view-resize";

interface SplitViewProps {
  /** Left pane — always rendered (full width when closed, a column when open). */
  left: ReactNode;
  /** Right pane — rendered only when `open`. */
  right: ReactNode;
  open: boolean;
  /** localStorage key for the persisted panel-width fraction. */
  storageKey?: string;
  /** Default right-panel fraction of the container width (0..1). */
  defaultFraction?: number;
  /**
   * Default LEFT-pane width in px. When set and there is no persisted fraction,
   * the first open sizes the left pane to this width (right pane takes the
   * rest) instead of using `defaultFraction`. A user drag still overrides it.
   */
  defaultLeftPx?: number;
  /**
   * Default RIGHT-panel width in px, the mirror of `defaultLeftPx`: the first
   * open sizes the panel to this width and the left pane takes the rest.
   * Ignored when `defaultLeftPx` is set.
   */
  defaultRightPx?: number;
  minLeftPx?: number;
  minRightPx?: number;
  /** Below this measured width, an open right panel becomes the only visible pane. */
  exclusiveBelowPx?: number;
  /** Accessible name used when the exclusive pane becomes a modal mobile surface. */
  exclusiveAriaLabel?: string;
  /**
   * Dismisses the exclusive pane. When set, that pane is presented as a pushed
   * page: it slides in from the right and a swipe from its left edge pops it.
   */
  exclusiveOnBack?: () => void;
  /**
   * Asked before the pushed page leaves, so a refused exit keeps the panel where
   * it is instead of sliding it away and staying open behind the animation.
   */
  exclusiveCanLeave?: () => Promise<boolean>;
  /**
   * The open right pane takes the whole width and the left pane is hidden, not
   * unmounted, so both keep their state when the split comes back.
   */
  rightOnly?: boolean;
}

// `inset-0` is the window, not the safe area. In landscape the notch and the
// rounded corners eat ~59px on each side, and the panel is the one surface that
// spans them; the insets are 0 on a desktop window, so this costs nothing there.
const exclusivePanelClass =
  "app-region-no-drag fixed inset-0 z-[60] flex min-h-0 min-w-0 flex-col overflow-hidden bg-background pl-[var(--app-inset-left)] pr-[var(--app-inset-right)]";

function noop(): void {}

function hasStoredFraction(storageKey: string | undefined): boolean {
  if (!storageKey) return false;
  try {
    return window.localStorage.getItem(storageKey) !== null;
  } catch {
    return false;
  }
}

function readStoredFraction(storageKey: string | undefined, fallback: number): number {
  if (!storageKey) return fallback;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw === null) return fallback;
    const value = Number.parseFloat(raw);
    return Number.isFinite(value) && value > 0 && value < 1 ? value : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Generic resizable two-pane shell: a flexible left pane and an optional right
 * panel separated by a draggable divider. Layout-only — knows nothing about
 * chat / preview / project; reusable across the chat page and the project page.
 */
export function SplitView({
  left,
  right,
  open,
  storageKey,
  defaultFraction = 0.55,
  defaultLeftPx,
  defaultRightPx,
  minLeftPx: minLeftProp = 360,
  minRightPx = 400,
  exclusiveBelowPx,
  exclusiveAriaLabel,
  exclusiveOnBack,
  exclusiveCanLeave,
  rightOnly = false,
}: SplitViewProps): ReactNode {
  const finePointer = useFinePointer();
  const mobileViewport = useMobileViewport();
  const minLeftPx = splitMinLeftPx({ minLeftPx: minLeftProp, finePointer, phone: mobileViewport });
  const containerRef = useRef<HTMLDivElement | null>(null);
  const exclusiveRef = useRef<HTMLElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [fraction, setFraction] = useState(() => readStoredFraction(storageKey, defaultFraction));
  const [dragging, setDragging] = useState(false);
  const fractionRef = useRef(fraction);
  fractionRef.current = fraction;
  // When `defaultLeftPx`/`defaultRightPx` is set and there's no persisted
  // width, pin that pane to its px until the user resizes the divider. Derived
  // each render so it stays exact across container resizes (and the load-time width settling)
  // instead of freezing a fraction at a transient width.
  const [hadStored] = useState(() => hasStoredFraction(storageKey));
  const userResizedRef = useRef(false);
  const usingPinnedDefault = !hadStored && !userResizedRef.current;

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      setContainerWidth(width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const moveTo = useCallback(
    (clientX: number) => {
      const el = containerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      userResizedRef.current = true;
      const panelPx = rect.right - clientX;
      const next = clampPanelFraction(rect.width, panelPx / rect.width, minLeftPx, minRightPx);
      fractionRef.current = next;
      setFraction(next);
    },
    [minLeftPx, minRightPx],
  );

  const persist = useCallback(() => {
    if (!storageKey) return;
    try {
      window.localStorage.setItem(storageKey, String(fractionRef.current));
    } catch {
      // Ignore quota / private-mode write failures — width just won't persist.
    }
  }, [storageKey]);

  const onHandlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(true);
  }, []);

  const endDrag = useCallback(() => {
    setDragging(false);
    persist();
  }, [persist]);

  const onHandleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const delta = event.key === "ArrowLeft" ? 0.03 : event.key === "ArrowRight" ? -0.03 : 0;
      if (delta === 0) return;
      event.preventDefault();
      const el = containerRef.current;
      const width = el?.getBoundingClientRect().width ?? 0;
      // Step from the currently-rendered position, which may be the pinned
      // default fraction rather than the (stale) stored one.
      const pinned =
        !hadStored && !userResizedRef.current
          ? pinnedDefaultFraction(width, { leftPx: defaultLeftPx, rightPx: defaultRightPx })
          : null;
      const base = pinned ?? fractionRef.current;
      userResizedRef.current = true;
      const next = clampPanelFraction(width, base + delta, minLeftPx, minRightPx);
      fractionRef.current = next;
      setFraction(next);
      persist();
    },
    [defaultLeftPx, defaultRightPx, hadStored, minLeftPx, minRightPx, persist],
  );

  const desiredFraction =
    (usingPinnedDefault
      ? pinnedDefaultFraction(containerWidth, { leftPx: defaultLeftPx, rightPx: defaultRightPx })
      : null) ?? fraction;
  const clampedFraction = clampPanelFraction(containerWidth, desiredFraction, minLeftPx, minRightPx);
  const panelWidth = containerWidth > 0 ? Math.round(clampedFraction * containerWidth) : null;
  const tabletCompact = useIsTabletCompact();
  const fullRight = open && rightOnly;
  const exclusivePanel =
    open &&
    !fullRight &&
    exclusiveBelowPx !== undefined &&
    shouldUseExclusivePanel(containerWidth, exclusiveBelowPx, tabletCompact);
  // A pushed page is a phone shape, not a narrow-window shape: a squeezed desktop
  // window is still a window, and taking its dialog role and focus trap away
  // because the pane measured under 768px would lose behavior a cursor relies on.
  const pushedPage = shouldPushPanelAsPage({
    exclusivePanel: Boolean(exclusivePanel),
    hasBackHandler: Boolean(exclusiveOnBack),
    mobileViewport,
    tabletCompact,
  });
  useMobileEdgeSwipeBack({
    enabled: pushedPage,
    targetRef: exclusiveRef,
    onBack: exclusiveOnBack ?? noop,
    ...(exclusiveCanLeave ? { canLeave: exclusiveCanLeave } : {}),
  });
  // Only the exclusive panel covers the window, so only it publishes the clearance;
  // the docked right pane sits away from the traffic lights and must not reserve room.
  const macTrafficLightClearance = useMacTrafficLightClearanceVars();
  const trapExclusiveFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const focusable = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((element) => element.offsetParent !== null);
    const first = focusable[0];
    const last = focusable.at(-1);
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div ref={containerRef} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
          (exclusivePanel || fullRight) && "hidden",
        )}
        aria-hidden={exclusivePanel || fullRight || undefined}
      >
        {left}
      </div>
      {open && exclusivePanel ? (
        // A pushed page is not a modal: it stops above the phone's tab bar so the
        // app's main navigation stays reachable from inside a panel. Squeezed
        // desktop windows keep the modal treatment they had. An upright iPad's
        // page covers the whole window, so it clears the status bar and the home
        // indicator itself; a phone's toolbar and tab bar already do.
        pushedPage ? (
          <section
            ref={exclusiveRef}
            className={cn(
              exclusivePanelClass,
              "animate-in slide-in-from-right-full duration-[var(--dur-nav-in)] ease-[var(--ease-spring-nav)] motion-reduce:animate-none phone:bottom-[calc(var(--app-inset-bottom)+4.25rem)] phone:z-40 not-phone:pt-[var(--app-inset-top)] not-phone:pb-[var(--app-inset-bottom)]",
            )}
            data-exclusive-panel="true"
            style={macTrafficLightClearance}
            aria-label={exclusiveAriaLabel ?? "Expanded panel"}
          >
            {right}
          </section>
        ) : (
          <section
            ref={exclusiveRef}
            className={exclusivePanelClass}
            data-exclusive-panel="true"
            style={macTrafficLightClearance}
            role="dialog"
            aria-modal="true"
            aria-label={exclusiveAriaLabel ?? "Expanded panel"}
            onKeyDown={trapExclusiveFocus}
          >
            {right}
          </section>
        )
      ) : open ? (
        <>
          {/* biome-ignore lint/a11y/useSemanticElements: interactive split-pane divider needs pointer and keyboard resizing. */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize panel"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(clampedFraction * 100)}
            tabIndex={0}
            onKeyDown={onHandleKeyDown}
            onPointerDown={onHandlePointerDown}
            // A finger's pointer stays captured by the divider it landed on, so its moves
            // and its lift arrive here rather than at the drag overlay a mouse drags across.
            onPointerMove={dragging ? (event) => moveTo(event.clientX) : undefined}
            onPointerUp={dragging ? endDrag : undefined}
            onPointerCancel={dragging ? endDrag : undefined}
            className={cn(
              "relative w-px shrink-0 cursor-col-resize touch-none bg-border transition-colors hover:bg-foreground/30",
              dragging && "bg-foreground/40",
              fullRight && "hidden",
            )}
          >
            {/* Wider invisible hit-area around the 1px divider: 13px for a cursor, 25px for a finger. */}
            <span
              aria-hidden
              className="absolute inset-y-0 -left-1.5 -right-1.5 z-10 not-phone:pointer-coarse:-left-3 not-phone:pointer-coarse:-right-3"
            />
          </div>
          <div
            className="flex min-h-0 shrink-0 flex-col overflow-hidden"
            style={panelWidth !== null && !fullRight ? { width: `${panelWidth}px` } : { flex: "1 1 0%" }}
          >
            {right}
          </div>
        </>
      ) : null}
      {dragging && (
        <div
          className="fixed inset-0 z-50 cursor-col-resize touch-none"
          onPointerMove={(event) => moveTo(event.clientX)}
          onPointerUp={endDrag}
          onPointerLeave={endDrag}
        />
      )}
    </div>
  );
}
