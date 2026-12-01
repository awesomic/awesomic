import { PanelLeft } from "lucide-react";
import type { ReactNode } from "react";
import { Button, SIDEBAR_DRAWER_TOGGLE_ATTR, useSidebar } from "../ui";
import { cn } from "../ui/cn";

/**
 * The window header with the two-level navigation: a strip over the page only. The rail and the panel run
 * the full height of the window, so the header starts where the panel ends and follows it as it folds.
 * Folded, the panel's own toggle is hidden with it, so the strip carries the one that brings it back. On a
 * tablet the panel is a drawer over the page, so the strip always follows the rail alone and always carries
 * the toggle, whatever width the desktop fold state remembers.
 */
export function NavHeader({ children }: { children: ReactNode }) {
  const { state, toggleSidebar, resizing, isTabletDrawer, openMobile } = useSidebar();
  const folded = isTabletDrawer || state === "collapsed";
  return (
    <header
      data-collapsed-shell-header
      className={cn(
        "app-region-drag fixed top-0 right-0 z-30 flex h-[calc(3.5rem+var(--app-inset-top))] shrink-0 items-center pt-[var(--app-inset-top)] pr-[var(--app-inset-right)] border-b border-border/60 bg-background transition-[left] duration-200 ease-linear",
        resizing && "duration-0",
        folded ? "left-[var(--nav-rail-width)]" : "left-[calc(var(--nav-rail-width)+var(--sidebar-width))]",
      )}
    >
      {folded && (
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={toggleSidebar}
          {...(isTabletDrawer
            ? {
                "aria-label": openMobile ? "Hide sidebar" : "Show sidebar",
                "aria-expanded": openMobile,
                // The drawer hands focus back to the element carrying this attribute when it closes.
                [SIDEBAR_DRAWER_TOGGLE_ATTR]: "",
              }
            : { "aria-label": "Expand sidebar" })}
          // With the drawer open the panel's own button is the one fold control; this one keeps its place.
          className={cn(
            "app-region-no-drag ml-2 shrink-0 translate-y-[2px] text-muted-foreground not-phone:pointer-coarse:size-10!",
            isTabletDrawer && openMobile && "invisible",
          )}
        >
          <PanelLeft className="size-4" />
        </Button>
      )}
      <div className="flex h-full min-w-0 flex-1 translate-y-[2px] items-center">{children}</div>
    </header>
  );
}
