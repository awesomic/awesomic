"use client";

import { PanelLeftIcon } from "lucide-react";
import { Slot } from "radix-ui";
import * as React from "react";
import { resolveSidebarPresentation, sidebarOverlaysContent } from "../../lib/sidebar-presentation";
import {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH_PX,
  MAX_SIDEBAR_WIDTH_PX,
  MIN_SIDEBAR_WIDTH_PX,
  parseStoredSidebarWidth,
} from "../../lib/sidebar-resize";
import { cn } from "../../lib/utils";
import { Button } from "./button";
import { Input } from "./input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "./sheet";
import { SidebarTabletDrawer, TABLET_DRAWER_SCRIM_SELECTOR, TABLET_DRAWER_SELECTOR } from "./sidebar-tablet-drawer";
import { Skeleton } from "./skeleton";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./tooltip";
import { useIsMobile, useIsTabletCompact } from "./use-mobile";
import { useSwipeToClose } from "./use-swipe-to-close";

const SIDEBAR_OPEN_KEY = "somic.sidebar.open";
const SIDEBAR_WIDTH = "16rem";
const SIDEBAR_WIDTH_MOBILE = "100dvw";
/** How long a tapped row waits for its page to render before the sheet closes anyway. */
const NAVIGATION_CLOSE_FALLBACK_MS = 4000;
const SIDEBAR_WIDTH_ICON = "3rem";
const PHONE_SHEET_SELECTOR = '[data-slot="sidebar"][data-mobile="true"]';

/**
 * The phone menu sheet. The sheet primitive ships no position of its own, so the
 * panel pins itself to the screen here; left to page-level rules, a menu opened
 * from a page they do not cover (a chat) rendered in flow, below the bottom of
 * the screen. It covers the screen on a phone. On an iPad mini held upright
 * (`phone-wide`) that would be a 744px sheet of short rows, so it slides in as a
 * side panel over a scrim (index.css), as iPadOS presents a sidebar; a phone held
 * sideways (`phone-landscape`) is just as wide, so it gets the same panel.
 */
export const PHONE_SHEET_CLASS =
  "fixed inset-y-0 inset-x-0 z-50 flex w-auto max-w-none touch-pan-y flex-col gap-0 border-r-0! bg-sidebar p-0 text-sidebar-foreground shadow-2xl phone-wide:right-auto phone-wide:w-96 phone-wide:border-r! phone-wide:border-sidebar-border phone-landscape:right-auto phone-landscape:w-96 phone-landscape:border-r! phone-landscape:border-sidebar-border";

type SidebarContextProps = {
  /** The saved docked state. An overlay sidebar never reads or writes it. */
  state: "expanded" | "collapsed";
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Whether the overlay sidebar — the phone sheet or the tablet drawer — is open. */
  openMobile: boolean;
  setOpenMobile: (open: boolean) => void;
  /**
   * Closes the overlay because the user navigated from it: the page that opens
   * keeps focus, instead of the tablet drawer handing it back to its toggle.
   */
  closeMobileForNavigation: () => void;
  /**
   * Closes the overlay once the page being opened has rendered, not when the row is tapped. A route is
   * a lazy chunk and the router swaps pages inside a transition, so closing at the tap uncovers the page
   * the user is leaving for as long as the new one loads. `settleNavigationClose` finishes it.
   */
  closeMobileWhenNavigated: () => void;
  /** Called by the router once a page has rendered: closes the overlay if a navigation is waiting on it. */
  settleNavigationClose: () => void;
  /** Whether the overlay's last close came from `closeMobileForNavigation`; reading it clears it. */
  takeClosedForNavigation: () => boolean;
  /** A phone: the sidebar is a full-width sheet. */
  isMobile: boolean;
  /** An upright iPad or a Split View pane: the sidebar slides over the content as a drawer. */
  isTabletDrawer: boolean;
  toggleSidebar: () => void;
  resizable: boolean;
  sidebarWidth: number;
  resizeSidebar: (width: number) => void;
  persistSidebarWidth: () => void;
  resizing: boolean;
  setResizing: (resizing: boolean) => void;
  /**
   * The width of a rail that sits left of the sidebar (`--sidebar-offset` on the provider), as a literal
   * length. The tablet drawer is portaled out of the provider, so it cannot read the variable itself.
   */
  railOffset: string;
};

const SidebarContext = React.createContext<SidebarContextProps | null>(null);

function readSidebarOpen(defaultOpen: boolean): boolean {
  try {
    const raw = localStorage.getItem(SIDEBAR_OPEN_KEY);
    return raw === null ? defaultOpen : raw === "true";
  } catch {
    return defaultOpen;
  }
}

function viewportWidth(): number {
  return typeof window === "undefined" ? Number.POSITIVE_INFINITY : window.innerWidth;
}

function readSidebarWidth(storageKey: string | undefined): number {
  if (!storageKey) return DEFAULT_SIDEBAR_WIDTH_PX;
  try {
    return parseStoredSidebarWidth(localStorage.getItem(storageKey), Number.POSITIVE_INFINITY);
  } catch {
    return DEFAULT_SIDEBAR_WIDTH_PX;
  }
}

function useSidebar() {
  const context = React.useContext(SidebarContext);
  if (!context) {
    throw new Error("useSidebar must be used within a SidebarProvider.");
  }
  return context;
}

/** Returns the sidebar context, or null when rendered outside a SidebarProvider. */
function useSidebarOptional() {
  return React.useContext(SidebarContext);
}

/**
 * Returns a function a navigating row calls right after it moves the router: on a phone or an upright iPad
 * the sidebar overlay covers the page being opened, so it closes. Docked sidebars and anything rendered
 * outside a provider are left alone.
 */
function useCloseSidebarForNavigation(): () => void {
  const sidebar = useSidebarOptional();
  const closeOverlay =
    sidebar && (sidebar.isMobile || sidebar.isTabletDrawer) ? sidebar.closeMobileWhenNavigated : null;
  return React.useCallback(() => closeOverlay?.(), [closeOverlay]);
}

function SidebarProvider({
  defaultOpen = true,
  open: openProp,
  onOpenChange: setOpenProp,
  resizable = false,
  widthStorageKey,
  className,
  style,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  resizable?: boolean;
  widthStorageKey?: string;
}) {
  const isMobile = useIsMobile();
  const isTabletCompact = useIsTabletCompact();
  const presentation = resolveSidebarPresentation({ phone: isMobile, tabletCompact: isTabletCompact });
  const isTabletDrawer = presentation === "tablet-drawer";
  const overlay = sidebarOverlaysContent(presentation);
  const [openMobile, setOpenMobile] = React.useState(false);
  const closedForNavigationRef = React.useRef(false);
  // A fresh open forgets how the previous one closed.
  React.useEffect(() => {
    if (openMobile) closedForNavigationRef.current = false;
  }, [openMobile]);
  const closeMobileForNavigation = React.useCallback(() => {
    closedForNavigationRef.current = true;
    setOpenMobile(false);
  }, []);
  const pendingNavigationCloseRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const settleNavigationClose = React.useCallback(() => {
    if (pendingNavigationCloseRef.current === null) return;
    clearTimeout(pendingNavigationCloseRef.current);
    pendingNavigationCloseRef.current = null;
    closeMobileForNavigation();
  }, [closeMobileForNavigation]);
  const closeMobileWhenNavigated = React.useCallback(() => {
    if (pendingNavigationCloseRef.current !== null) clearTimeout(pendingNavigationCloseRef.current);
    // A navigation that never renders a new page (same URL, a failed chunk) must not strand the sheet open.
    pendingNavigationCloseRef.current = setTimeout(settleNavigationClose, NAVIGATION_CLOSE_FALLBACK_MS);
  }, [settleNavigationClose]);
  const cancelNavigationClose = React.useCallback(() => {
    if (pendingNavigationCloseRef.current === null) return;
    clearTimeout(pendingNavigationCloseRef.current);
    pendingNavigationCloseRef.current = null;
  }, []);
  // A sheet the user dismissed or reopened by hand is not the one a tap asked to close: forget the request.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `openMobile` is the trigger: every manual open or close cancels a waiting close.
  React.useEffect(() => cancelNavigationClose, [openMobile, cancelNavigationClose]);
  const takeClosedForNavigation = React.useCallback(() => {
    const closed = closedForNavigationRef.current;
    closedForNavigationRef.current = false;
    return closed;
  }, []);
  const [_open, _setOpen] = React.useState(() => readSidebarOpen(defaultOpen));
  const initialWidth = React.useRef(readSidebarWidth(widthStorageKey));
  const desiredSidebarWidth = React.useRef(initialWidth.current);
  const [sidebarWidth, setSidebarWidth] = React.useState(() =>
    clampSidebarWidth(initialWidth.current, viewportWidth()),
  );
  const [resizing, setResizing] = React.useState(false);
  const open = openProp ?? _open;

  // The overlay sheet is a one-way latch otherwise: leaving the phone layout
  // swaps the branch instead of closing the sheet, so coming back mounts
  // `<Sheet open>` full-bleed over the page the user was reading. A rotated
  // iPad is the same: turning it sideways docks the sidebar per the saved
  // state, and turning it back must not find the drawer still open.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `presentation` is the trigger: every layout change closes the overlay.
  React.useEffect(() => {
    setOpenMobile(false);
  }, [presentation]);

  const resizeSidebar = React.useCallback((width: number) => {
    const next = clampSidebarWidth(width, viewportWidth());
    desiredSidebarWidth.current = next;
    setSidebarWidth(next);
  }, []);

  const persistSidebarWidth = React.useCallback(() => {
    if (!widthStorageKey) return;
    try {
      localStorage.setItem(widthStorageKey, String(desiredSidebarWidth.current));
    } catch {
      // localStorage can be unavailable in private or embedded browser contexts.
    }
  }, [widthStorageKey]);

  React.useEffect(() => {
    if (!resizable) return;
    const sync = () => {
      const next = clampSidebarWidth(desiredSidebarWidth.current, viewportWidth());
      setSidebarWidth(next);
    };
    window.addEventListener("resize", sync);
    sync();
    return () => window.removeEventListener("resize", sync);
  }, [resizable]);

  const setOpen = React.useCallback(
    (value: boolean | ((value: boolean) => boolean)) => {
      const openState = typeof value === "function" ? value(open) : value;
      if (setOpenProp) setOpenProp(openState);
      else _setOpen(openState);
      try {
        localStorage.setItem(SIDEBAR_OPEN_KEY, String(openState));
      } catch {
        // localStorage can be unavailable in private or embedded browser contexts.
      }
    },
    [open, setOpenProp],
  );

  // An overlay toggles only its own transient flag, so using an iPad upright
  // never rewrites the docked open/collapsed choice saved for wider screens.
  const toggleSidebar = React.useCallback(() => {
    if (overlay) setOpenMobile((value) => !value);
    else setOpen((value) => !value);
  }, [overlay, setOpen]);

  const state = open ? "expanded" : "collapsed";
  const railOffsetStyle = (style as Record<string, unknown> | undefined)?.["--sidebar-offset"];
  const railOffset = typeof railOffsetStyle === "string" ? railOffsetStyle : "0px";
  const contextValue = React.useMemo<SidebarContextProps>(
    () => ({
      state,
      open,
      setOpen,
      isMobile,
      isTabletDrawer,
      openMobile,
      setOpenMobile,
      closeMobileForNavigation,
      closeMobileWhenNavigated,
      settleNavigationClose,
      takeClosedForNavigation,
      toggleSidebar,
      resizable,
      sidebarWidth,
      resizeSidebar,
      persistSidebarWidth,
      resizing,
      setResizing,
      railOffset,
    }),
    [
      state,
      open,
      setOpen,
      isMobile,
      isTabletDrawer,
      openMobile,
      closeMobileForNavigation,
      closeMobileWhenNavigated,
      settleNavigationClose,
      takeClosedForNavigation,
      toggleSidebar,
      resizable,
      sidebarWidth,
      resizeSidebar,
      persistSidebarWidth,
      resizing,
      railOffset,
    ],
  );

  return (
    <SidebarContext.Provider value={contextValue}>
      <TooltipProvider delayDuration={0}>
        <div
          data-slot="sidebar-wrapper"
          style={
            {
              "--sidebar-width": resizable ? `${sidebarWidth}px` : SIDEBAR_WIDTH,
              "--sidebar-width-mobile": SIDEBAR_WIDTH_MOBILE,
              "--sidebar-width-icon": SIDEBAR_WIDTH_ICON,
              ...style,
            } as React.CSSProperties
          }
          className={cn("group/sidebar-wrapper flex min-h-svh w-full", className)}
          {...props}
        >
          {children}
        </div>
      </TooltipProvider>
    </SidebarContext.Provider>
  );
}

function Sidebar({
  side = "left",
  variant = "sidebar",
  collapsible = "offcanvas",
  className,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  side?: "left" | "right";
  variant?: "sidebar" | "floating" | "inset";
  collapsible?: "offcanvas" | "icon" | "none";
}) {
  const {
    isMobile,
    isTabletDrawer,
    state,
    openMobile,
    setOpenMobile,
    takeClosedForNavigation,
    resizable,
    sidebarWidth,
    resizeSidebar,
    persistSidebarWidth,
    resizing,
    setResizing,
    railOffset,
  } = useSidebar();
  const activeResizePointerId = React.useRef<number | null>(null);
  const containerRef = React.useRef<HTMLDivElement>(null);
  // A folded off-canvas panel is only moved out of view: take it out of the tab order, and keep focus in sight.
  const foldedAway = !isMobile && state === "collapsed" && collapsible === "offcanvas";

  const wasFoldedAway = React.useRef(foldedAway);
  // A layout effect: it runs before the browser drops focus from the now-inert panel, so it can still see where focus was.
  React.useLayoutEffect(() => {
    const justFolded = foldedAway && !wasFoldedAway.current;
    wasFoldedAway.current = foldedAway;
    if (!justFolded || !containerRef.current?.contains(document.activeElement)) return;
    // Focus was in the panel as it folded: hand it to the control that brings the panel back.
    document.querySelector<HTMLElement>('[data-collapsed-shell-header] button[aria-label="Expand sidebar"]')?.focus();
  }, [foldedAway]);

  const moveTo = React.useCallback(
    (clientX: number) => {
      // The panel may start after a rail (`--sidebar-offset`), so its width is measured from its own left edge.
      const leftEdge = containerRef.current?.getBoundingClientRect().left ?? 0;
      resizeSidebar(side === "left" ? clientX - leftEdge : viewportWidth() - clientX);
    },
    [resizeSidebar, side],
  );

  const endResize = React.useCallback(
    (target?: HTMLDivElement) => {
      const pointerId = activeResizePointerId.current;
      if (pointerId === null) return;
      activeResizePointerId.current = null;
      if (target?.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
      setResizing(false);
      persistSidebarWidth();
    },
    [persistSidebarWidth, setResizing],
  );

  React.useEffect(() => {
    if ((isMobile || isTabletDrawer || state === "collapsed") && activeResizePointerId.current !== null) {
      activeResizePointerId.current = null;
      setResizing(false);
      persistSidebarWidth();
    }
  }, [isMobile, isTabletDrawer, persistSidebarWidth, setResizing, state]);

  const onResizePointerDown = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      activeResizePointerId.current = event.pointerId;
      event.currentTarget.setPointerCapture(event.pointerId);
      setResizing(true);
    },
    [setResizing],
  );

  const onResizePointerMove = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (activeResizePointerId.current !== event.pointerId) return;
      moveTo(event.clientX);
    },
    [moveTo],
  );

  const onResizePointerEnd = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (activeResizePointerId.current !== event.pointerId) return;
      endResize(event.currentTarget);
    },
    [endResize],
  );

  const onResizeLostPointerCapture = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (activeResizePointerId.current === event.pointerId) endResize();
    },
    [endResize],
  );

  const onResizeKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const growingKey = side === "left" ? "ArrowRight" : "ArrowLeft";
      const shrinkingKey = side === "left" ? "ArrowLeft" : "ArrowRight";
      if (event.key !== growingKey && event.key !== shrinkingKey) return;
      event.preventDefault();
      resizeSidebar(sidebarWidth + (event.key === growingKey ? 16 : -16));
      persistSidebarWidth();
    },
    [persistSidebarWidth, resizeSidebar, side, sidebarWidth],
  );

  const closeMobileSidebar = React.useCallback(() => setOpenMobile(false), [setOpenMobile]);
  useSwipeToClose({
    enabled: (isMobile || isTabletDrawer) && openMobile,
    selector: isTabletDrawer ? TABLET_DRAWER_SELECTOR : PHONE_SHEET_SELECTOR,
    // The drawer's scrim fades with the finger; the phone sheet has no scrim.
    ...(isTabletDrawer ? { overlaySelector: TABLET_DRAWER_SCRIM_SELECTOR } : {}),
    onClose: closeMobileSidebar,
    direction: side === "left" ? "left" : "right",
  });

  if (collapsible === "none") {
    return (
      <div
        data-slot="sidebar"
        className={cn("flex h-full w-[var(--sidebar-width)] flex-col bg-sidebar text-sidebar-foreground", className)}
        {...props}
      >
        {children}
      </div>
    );
  }

  if (isMobile) {
    return (
      <Sheet open={openMobile} onOpenChange={setOpenMobile} {...props}>
        <SheetContent
          data-sidebar="sidebar"
          data-slot="sidebar"
          data-mobile="true"
          side={side}
          motion="slide"
          showCloseButton={false}
          className={PHONE_SHEET_CLASS}
        >
          <SheetHeader className="sr-only">
            <SheetTitle>Sidebar</SheetTitle>
            <SheetDescription>Displays the mobile sidebar.</SheetDescription>
          </SheetHeader>
          <div data-mobile-sidebar-content className="flex h-full min-h-0 w-full flex-col overflow-hidden">
            {children}
          </div>
        </SheetContent>
      </Sheet>
    );
  }

  if (isTabletDrawer) {
    return (
      <SidebarTabletDrawer
        open={openMobile}
        onOpenChange={setOpenMobile}
        side={side}
        railOffset={railOffset}
        takeClosedForNavigation={takeClosedForNavigation}
      >
        {children}
      </SidebarTabletDrawer>
    );
  }

  return (
    <div
      className="group peer hidden text-sidebar-foreground md:block"
      data-state={state}
      data-collapsible={state === "collapsed" ? collapsible : ""}
      data-variant={variant}
      data-side={side}
      data-resizing={resizing}
      data-slot="sidebar"
    >
      <div
        data-slot="sidebar-gap"
        className={cn(
          "relative w-[var(--sidebar-width)] bg-transparent transition-[width] duration-200 ease-linear group-data-[resizing=true]:duration-0",
          "group-data-[collapsible=offcanvas]:w-0",
          "group-data-[side=right]:rotate-180",
          variant === "floating" || variant === "inset"
            ? "group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+1rem)]"
            : "group-data-[collapsible=icon]:w-[var(--sidebar-width-icon)]",
        )}
      />
      <div
        ref={containerRef}
        inert={foldedAway}
        data-slot="sidebar-container"
        data-side={side}
        className={cn(
          "fixed inset-y-0 z-10 hidden h-svh w-[var(--sidebar-width)] transition-[width] duration-200 ease-linear group-data-[resizing=true]:duration-0 md:flex",
          // `--sidebar-offset` is the width of a rail that sits left of this sidebar (the two-level navigation).
          "data-[side=left]:left-[var(--sidebar-offset,0px)] data-[side=right]:right-0",
          "data-[side=left]:group-data-[collapsible=offcanvas]:left-[calc(var(--sidebar-offset,0px)-var(--sidebar-width))]",
          "data-[side=right]:group-data-[collapsible=offcanvas]:right-[calc(var(--sidebar-width)*-1)]",
          variant === "floating" || variant === "inset"
            ? "p-2 group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+1rem+2px)]"
            : "group-data-[collapsible=icon]:w-[var(--sidebar-width-icon)] group-data-[side=left]:border-r group-data-[side=right]:border-l",
          className,
        )}
        {...props}
      >
        <div
          data-sidebar="sidebar"
          data-slot="sidebar-inner"
          className="flex size-full flex-col bg-sidebar group-data-[variant=floating]:rounded-lg group-data-[variant=floating]:shadow-sm group-data-[variant=floating]:ring-1 group-data-[variant=floating]:ring-sidebar-border"
        >
          {children}
        </div>
        {/* Kept while the panel is folded away (it is inert then), so a focused handle is still in the panel when focus is handed on. */}
        {resizable && (state === "expanded" || foldedAway) && (
          // biome-ignore lint/a11y/useSemanticElements: interactive split-pane divider needs pointer and keyboard resizing.
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize sidebar"
            aria-valuemin={MIN_SIDEBAR_WIDTH_PX}
            aria-valuemax={MAX_SIDEBAR_WIDTH_PX}
            aria-valuenow={sidebarWidth}
            tabIndex={0}
            onKeyDown={onResizeKeyDown}
            onPointerDown={onResizePointerDown}
            onPointerMove={onResizePointerMove}
            onPointerUp={onResizePointerEnd}
            onPointerCancel={onResizePointerEnd}
            onLostPointerCapture={onResizeLostPointerCapture}
            className={cn(
              "absolute inset-y-0 z-20 w-3 cursor-col-resize focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring",
              "data-[side=left]:-right-1.5 data-[side=right]:-left-1.5",
            )}
            data-side={side}
          >
            <span
              aria-hidden
              className={cn(
                "absolute inset-y-0 w-px bg-transparent transition-colors hover:bg-sidebar-border",
                resizing && "bg-sidebar-border",
                side === "left" ? "left-1.5" : "right-1.5",
              )}
            />
          </div>
        )}
      </div>
      {resizing && <div aria-hidden className="pointer-events-none fixed inset-0 z-50 cursor-col-resize" />}
    </div>
  );
}

function SidebarTrigger({ className, onClick, ...props }: React.ComponentProps<typeof Button>) {
  const { toggleSidebar } = useSidebar();

  return (
    <Button
      data-sidebar="trigger"
      data-slot="sidebar-trigger"
      variant="ghost"
      size="icon-sm"
      className={cn("text-sidebar-foreground", className)}
      onClick={(event) => {
        onClick?.(event);
        toggleSidebar();
      }}
      {...props}
    >
      <PanelLeftIcon className="size-4" />
      <span className="sr-only">Toggle Sidebar</span>
    </Button>
  );
}

function SidebarInset({ className, ...props }: React.ComponentProps<"main">) {
  return (
    <main
      data-slot="sidebar-inset"
      className={cn("relative flex min-w-0 flex-1 flex-col bg-background", className)}
      {...props}
    />
  );
}

function SidebarInput({ className, ...props }: React.ComponentProps<typeof Input>) {
  return (
    <Input
      data-slot="sidebar-input"
      data-sidebar="input"
      className={cn("h-8 bg-muted/20 dark:bg-muted/30", className)}
      {...props}
    />
  );
}

function SidebarHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-header"
      data-sidebar="header"
      className={cn("flex flex-col gap-2 p-2", className)}
      {...props}
    />
  );
}

function SidebarFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-footer"
      data-sidebar="footer"
      className={cn("flex flex-col gap-2 p-2", className)}
      {...props}
    />
  );
}

function SidebarContent({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-content"
      data-sidebar="content"
      className={cn("flex min-h-0 flex-1 flex-col gap-0 overflow-auto", className)}
      {...props}
    />
  );
}

function SidebarGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-group"
      data-sidebar="group"
      className={cn("relative flex w-full min-w-0 flex-col px-2 py-1", className)}
      {...props}
    />
  );
}

function SidebarGroupLabel({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-group-label"
      data-sidebar="group-label"
      className={cn("flex h-7 shrink-0 items-center px-2 text-xs font-medium text-sidebar-foreground/60", className)}
      {...props}
    />
  );
}

function SidebarGroupContent({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-group-content"
      data-sidebar="group-content"
      className={cn("w-full text-xs", className)}
      {...props}
    />
  );
}

function SidebarMenu({ className, ...props }: React.ComponentProps<"ul">) {
  return (
    <ul
      data-slot="sidebar-menu"
      data-sidebar="menu"
      className={cn("flex w-full min-w-0 flex-col gap-1", className)}
      {...props}
    />
  );
}

function SidebarMenuItem({ className, ...props }: React.ComponentProps<"li">) {
  return (
    <li
      data-slot="sidebar-menu-item"
      data-sidebar="menu-item"
      className={cn("group/menu-item relative", className)}
      {...props}
    />
  );
}

function SidebarMenuBadge({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-menu-badge"
      data-sidebar="menu-badge"
      className={cn(
        "pointer-events-none absolute right-1 flex h-5 min-w-5 items-center justify-center rounded-md px-1 text-xs font-medium text-sidebar-foreground tabular-nums select-none",
        className,
      )}
      {...props}
    />
  );
}

function SidebarMenuButton({
  asChild = false,
  isActive = false,
  variant = "default",
  size = "default",
  tooltip,
  className,
  ...props
}: React.ComponentProps<"button"> & {
  asChild?: boolean;
  isActive?: boolean;
  tooltip?: string | React.ComponentProps<typeof TooltipContent>;
  variant?: "default" | "outline";
  size?: "default" | "sm" | "lg";
}) {
  const Comp = asChild ? Slot.Root : "button";
  const { isMobile, isTabletDrawer, state } = useSidebar();
  const button = (
    <Comp
      data-slot="sidebar-menu-button"
      data-sidebar="menu-button"
      data-size={size}
      data-active={isActive}
      className={cn(
        "peer/menu-button flex w-full items-center gap-2 overflow-hidden rounded-md p-2 text-left text-xs outline-none transition-[width,height,padding]",
        "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring active:bg-sidebar-accent active:text-sidebar-accent-foreground",
        "disabled:pointer-events-none disabled:opacity-50 data-[active=true]:bg-sidebar-accent data-[active=true]:text-sidebar-accent-foreground [&>svg]:size-4 [&>svg]:shrink-0",
        variant === "outline" &&
          "bg-background shadow-[0_0_0_1px_var(--sidebar-border)] hover:shadow-[0_0_0_1px_var(--sidebar-accent)]",
        size === "sm" && "h-7",
        size === "default" &&
          "h-7 group-data-[collapsible=icon]:mx-auto group-data-[collapsible=icon]:size-7! group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-1.5!",
        size === "lg" &&
          "h-12 group-data-[collapsible=icon]:mx-auto group-data-[collapsible=icon]:h-12! group-data-[collapsible=icon]:w-7! group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-0!",
        // The icon rail under a finger (a landscape iPad with the sidebar collapsed): each
        // icon is a 40px target in the 48px rail instead of a 28px cursor target, reaching
        // into its group's 8px padding so it stays on the rail's centre line.
        size === "default" &&
          "not-phone:pointer-coarse:group-data-[collapsible=icon]:-mx-1! not-phone:pointer-coarse:group-data-[collapsible=icon]:size-10!",
        size === "lg" &&
          "not-phone:pointer-coarse:group-data-[collapsible=icon]:-mx-1! not-phone:pointer-coarse:group-data-[collapsible=icon]:w-10!",
        className,
      )}
      {...props}
    />
  );

  if (!tooltip || state !== "collapsed" || isMobile || isTabletDrawer) return button;

  const tooltipProps = typeof tooltip === "string" ? { children: tooltip } : tooltip;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="right" align="center" {...tooltipProps} />
    </Tooltip>
  );
}

function SidebarMenuSub({ className, ...props }: React.ComponentProps<"ul">) {
  return (
    <ul
      data-slot="sidebar-menu-sub"
      data-sidebar="menu-sub"
      className={cn(
        "mx-3.5 flex min-w-0 translate-x-px flex-col gap-1 border-l border-sidebar-border px-2.5 py-0.5 group-data-[collapsible=icon]:hidden",
        className,
      )}
      {...props}
    />
  );
}

function SidebarMenuSubItem({ className, ...props }: React.ComponentProps<"li">) {
  return (
    <li
      data-slot="sidebar-menu-sub-item"
      data-sidebar="menu-sub-item"
      className={cn("relative", className)}
      {...props}
    />
  );
}

function SidebarMenuSubButton({
  asChild = false,
  isActive = false,
  size = "md",
  className,
  ...props
}: React.ComponentProps<"a"> & {
  asChild?: boolean;
  isActive?: boolean;
  size?: "sm" | "md";
}) {
  const Comp = asChild ? Slot.Root : "a";
  return (
    <Comp
      data-slot="sidebar-menu-sub-button"
      data-sidebar="menu-sub-button"
      data-size={size}
      data-active={isActive}
      className={cn(
        "flex h-7 w-full min-w-0 items-center gap-2 overflow-hidden rounded-md px-2 text-left text-sidebar-foreground outline-none hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring active:bg-sidebar-accent active:text-sidebar-accent-foreground data-[active=true]:bg-sidebar-accent data-[active=true]:text-sidebar-accent-foreground [&>svg]:size-3.5",
        size === "sm" ? "text-xs" : "text-xs",
        className,
      )}
      {...props}
    />
  );
}

function SidebarMenuSkeleton({
  className,
  showIcon = false,
  ...props
}: React.ComponentProps<"div"> & { showIcon?: boolean }) {
  const width = React.useMemo(() => `${Math.floor(Math.random() * 40) + 50}%`, []);
  return (
    <div className={cn("flex h-8 items-center gap-2 rounded-md px-2", className)} {...props}>
      {showIcon && <Skeleton className="size-4 rounded-md" data-sidebar="menu-skeleton-icon" />}
      <Skeleton
        className="h-4 max-w-[var(--skeleton-width)] flex-1"
        style={{ "--skeleton-width": width } as React.CSSProperties}
      />
    </div>
  );
}

export {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInput,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSkeleton,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarProvider,
  SidebarTrigger,
  useCloseSidebarForNavigation,
  useSidebar,
  useSidebarOptional,
};
