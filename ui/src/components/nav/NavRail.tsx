import { type ReactNode, useEffect } from "react";
import { useMacTrafficLightClearance } from "../../hooks/use-mac-traffic-light-clearance";
import type { ZoneCounts } from "../project/sidebar-zone";
import { useNeedsYou } from "../recents/use-needs-you";
import { handOffTabFromRail, useSidebar } from "../ui";
import { cn } from "../ui/cn";
import { BlackFridayRailItem } from "./BlackFridayRailItem";
import { keepSectionState } from "./keep-section";
import { NavRailLink } from "./NavRailItem";
import { navShortcutLabel } from "./nav-shortcuts";
import { preloadSection, preloadSectionsWhenIdle } from "./preload-section";
import { RailActions } from "./RailActions";
import { RailLogo } from "./RailLogo";
import { railBadge } from "./rail-badge";
import type { NavSectionId } from "./section-for-path";
import type { NavSection } from "./sections";

/**
 * Level one of the left navigation: where the reader is in the product. It runs the full height of the
 * window, with the logo on top, the sections and Help below it, and the account at the foot. Level two is
 * the panel beside it.
 */
export function NavRail({
  sections,
  active,
  targetFor,
  accountMenu,
}: {
  sections: readonly NavSection[];
  active: NavSectionId;
  /** Where a click on a section goes: the page last open there, or its home. */
  targetFor: (id: NavSectionId) => string;
  /** The account button at the foot: the avatar with its menu. */
  accountMenu: ReactNode;
}) {
  // Read here, not in the shell: an inbox refresh then re-renders the rail alone, and only when the rail is on.
  const counts: ZoneCounts = useNeedsYou().byZone;
  // The macOS traffic lights sit over the top of the window, which is now the top of the rail.
  const trafficLights = useMacTrafficLightClearance();
  // A click on a section unfolds a folded panel, the same as its own button: the section is then in view.
  const { state, toggleSidebar, isTabletDrawer, openMobile } = useSidebar();
  const unfoldPanel = () => {
    if (isTabletDrawer ? !openMobile : state === "collapsed") toggleSidebar();
  };
  // Warm the sections' code in the background, so the first click on each is not the one that waits for it.
  useEffect(() => preloadSectionsWhenIdle(sections.map((section) => section.id)), [sections]);
  return (
    <nav
      aria-label="Primary"
      data-nav-rail
      // With the tablet drawer open, Tab out of either end of the rail goes back into the drawer.
      onKeyDown={(event) => {
        if (isTabletDrawer && openMobile) handOffTabFromRail(event);
      }}
      // A click on the rail's empty space (or the logo) unfolds a folded panel, as its own button does.
      onClick={(event) => {
        if (!(event.target as Element).closest("a, button")) unfoldPanel();
      }}
      className={cn(
        "fixed inset-y-0 left-0 z-[45] hidden w-[var(--nav-rail-width)] flex-col items-center overflow-y-auto border-r border-sidebar-border bg-sidebar px-1 pb-[max(0.75rem,var(--app-inset-bottom))] text-sidebar-foreground md:flex",
        // Below the macOS traffic lights, or below the iOS status bar (`--app-inset-top`, 0 anywhere else).
        trafficLights ? "pt-12" : "pt-[calc(0.875rem+var(--app-inset-top))]",
      )}
    >
      <RailLogo />
      <ul className="mt-3 flex w-full flex-col items-center gap-2">
        {sections.map((section) => (
          <li key={section.id} className="w-full">
            <NavRailLink
              to={section.id === active ? section.homePath : targetFor(section.id)}
              label={section.label}
              railLabel={section.railLabel}
              shortcut={navShortcutLabel(section.shortcutDigit)}
              icon={section.icon}
              active={section.id === active}
              badge={railBadge(section.id, counts)}
              // The rail names the section it opens: going back to a chat page from the Tasks item opens Tasks,
              // not Projects, which keeps a chat page open while Projects is the open section.
              state={keepSectionState(section.id)}
              onClick={unfoldPanel}
              onPreload={() => preloadSection(section.id)}
            />
          </li>
        ))}
        <BlackFridayRailItem />
        <RailActions />
      </ul>
      <div className="mt-auto pt-3">{accountMenu}</div>
    </nav>
  );
}
