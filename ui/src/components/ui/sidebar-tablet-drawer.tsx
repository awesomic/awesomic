"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { drawerCloseReturnsFocusToToggle } from "../../lib/sidebar-presentation";
import { cn } from "../../lib/utils";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "./sheet";

/** Marks the drawer so the swipe-to-close hook and the scrim rule (index.css) can find it. */
export const TABLET_DRAWER_SELECTOR = '[data-slot="sidebar"][data-tablet-drawer="true"]';
/** The dimmed strip over the page, beside the drawer. The swipe-to-close hook fades it with the finger. */
export const TABLET_DRAWER_SCRIM_SELECTOR = "[data-tablet-drawer-scrim]";

/** The primary rail (level one). It stays above the scrim and the drawer, and is never "outside" the drawer. */
const NAV_RAIL_SELECTOR = "[data-nav-rail]";

const TABBABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [contenteditable="true"], [tabindex]:not([tabindex="-1"])';

const isRendered = (el: HTMLElement) => el.getClientRects().length > 0;

function tabbablesIn(root: ParentNode, selector: string): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(selector)].filter(isRendered);
}

const RAIL_TABBABLE = `${NAV_RAIL_SELECTOR} :is(a[href], button:not([disabled]))`;

/**
 * Tab at an end of the drawer moves on to the rail, and Tab at an end of the rail moves back into the drawer,
 * so the two levels form one loop and a keyboard user is never dropped onto the dimmed page. `from` names the
 * element the key was pressed in. Returns true when it moved focus.
 */
function handOffTab(event: React.KeyboardEvent<HTMLElement>, from: "drawer" | "rail"): boolean {
  if (event.key !== "Tab") return false;
  const drawer = document.querySelector<HTMLElement>(TABLET_DRAWER_SELECTOR);
  if (!drawer) return false;
  const inside = tabbablesIn(drawer, TABBABLE);
  const rail = tabbablesIn(document, RAIL_TABBABLE);
  if (rail.length === 0 || inside.length === 0) return false;
  const own = from === "drawer" ? inside : rail;
  const other = from === "drawer" ? rail : inside;
  const active = document.activeElement;
  // The drawer container itself takes focus when it opens, so Shift+Tab from it counts as the start.
  const atStart = active === own[0] || (from === "drawer" && active === drawer);
  const target = event.shiftKey
    ? atStart
      ? other[other.length - 1]
      : undefined
    : active === own[own.length - 1]
      ? other[0]
      : undefined;
  if (!target) return false;
  event.preventDefault();
  event.stopPropagation();
  target.focus();
  return true;
}

/** For the rail's own key handler: Tab out of either end of the rail goes back into the open drawer. */
export function handOffTabFromRail(event: React.KeyboardEvent<HTMLElement>): boolean {
  return handOffTab(event, "rail");
}

/** The shell header's toggle that opens the tablet drawer; a dismissed drawer hands focus back to it. */
export const SIDEBAR_DRAWER_TOGGLE_ATTR = "data-sidebar-drawer-toggle";

/**
 * An upright iPad's sidebar: the desktop panel, slid over the content instead of
 * docked beside it. With the two-level navigation it starts after the rail
 * (`railOffset`), so the rail stays visible and tappable: switching sections
 * swaps the panel's content and leaves the drawer open. That needs the sheet to
 * be non-modal (a modal one blocks every tap outside it) and the scrim to be our
 * own strip beside the rail. It closes on a scrim tap, Escape, a swipe left, or
 * a navigation to a page from the panel. Never resizable:
 * its width is not the docked width the user dragged. It has no Radix trigger
 * (the toggle lives in the shell header), so the close hands focus back to that
 * toggle itself — unless the drawer closed because the user navigated, when the
 * destination keeps focus.
 */
export function SidebarTabletDrawer({
  open,
  onOpenChange,
  side,
  railOffset = "0px",
  takeClosedForNavigation,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side: "left" | "right";
  /** Width of the rail left of the drawer, as a literal length (the drawer is portaled out of the provider). */
  railOffset?: string;
  takeClosedForNavigation: () => boolean;
  children: React.ReactNode;
}) {
  const drawerRef = React.useRef<HTMLDivElement | null>(null);
  // A rail on the left edge only; the right-hand drawer has none.
  const hasRail = side === "left" && railOffset !== "0px";
  return (
    <>
      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            aria-hidden="true"
            data-tablet-drawer-scrim
            style={hasRail ? { left: railOffset } : undefined}
            className={cn(
              "app-region-no-drag fixed inset-y-0 right-0 z-[43] bg-black/20 duration-200 animate-in fade-in-0",
              !hasRail && "left-0",
            )}
          />,
          document.body,
        )}
      <Sheet open={open} onOpenChange={onOpenChange} modal={false}>
        <SheetContent
          data-sidebar="sidebar"
          data-slot="sidebar"
          data-tablet-drawer="true"
          side={side}
          motion="slide"
          showCloseButton={false}
          // Focus the panel, not its first control: a tap that opens the drawer
          // must not light the close toggle's focus ring. Tab still walks in.
          ref={drawerRef}
          style={hasRail ? { left: railOffset } : undefined}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
          }}
          // The rail is level one of the same navigation: a tap there is not a dismissal.
          onPointerDownOutside={(event) => {
            if (event.target instanceof Element && event.target.closest(NAV_RAIL_SELECTOR)) event.preventDefault();
          }}
          // Focus moving away (to the rail, or to the page a section just opened) never closes the drawer; a tap
          // on the scrim, Escape, a swipe and the fold button do.
          onFocusOutside={(event) => event.preventDefault()}
          onKeyDownCapture={(event) => {
            if (hasRail) handOffTab(event, "drawer");
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const active = document.activeElement;
            const focusLost = !active || active === document.body || (drawerRef.current?.contains(active) ?? false);
            if (!drawerCloseReturnsFocusToToggle({ closedForNavigation: takeClosedForNavigation(), focusLost })) return;
            document.querySelector<HTMLElement>(`[${SIDEBAR_DRAWER_TOGGLE_ATTR}]`)?.focus({ preventScroll: true });
          }}
          // The edge it slides from may carry a side inset: an iPhone Duo's inner
          // screen held sideways gets this drawer, an iPad never reports one. The
          // drawer grows by the inset, so its rows keep their full 20rem. Beside a
          // rail it sits at z-44, under the rail (z-45), so the slide-in passes
          // behind the rail instead of over it.
          className={cn(
            "fixed inset-y-0 outline-none flex h-full touch-pan-y flex-col gap-0 bg-sidebar p-0 text-sidebar-foreground shadow-2xl",
            hasRail ? "z-[44]" : "z-50",
            side === "left"
              ? cn(
                  "border-r border-sidebar-border",
                  hasRail
                    ? // The slide-in is a spring that overshoots ~3% (~9px) past its rest position, which would
                      // open a gap between the rail and the panel. A sidebar-coloured strip, hung off the panel's
                      // left edge and hidden under the rail at rest, fills it: the motion stays, the seam never shows.
                      "w-80 before:absolute before:inset-y-0 before:right-full before:w-6 before:bg-sidebar"
                    : "left-0 w-[calc(20rem+var(--app-inset-left))] pl-[var(--app-inset-left)]",
                )
              : "right-0 w-[calc(20rem+var(--app-inset-right))] border-l border-sidebar-border pr-[var(--app-inset-right)]",
          )}
        >
          <SheetHeader className="sr-only">
            <SheetTitle>Sidebar</SheetTitle>
            <SheetDescription>Projects, chats and navigation.</SheetDescription>
          </SheetHeader>
          <div className="flex h-full min-h-0 w-full flex-col overflow-hidden">{children}</div>
        </SheetContent>
      </Sheet>
    </>
  );
}
