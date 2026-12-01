import { useRef } from "react";
import { useNavigate } from "react-router-dom";
import { formatUnreadCount } from "@/components/project/sidebar-navigation-helpers";
import { useNeedsYou } from "@/components/recents/use-needs-you";
import { Badge, useIsMobile, useSidebar } from "@/components/ui";
import { useMobileKeyboardTransform } from "@/hooks/use-mobile-keyboard";
import { activeMobileTab, mobileTabNavigation, mobileTabs } from "../nav/mobile-tabs";
import { railBadge } from "../nav/rail-badge";
import type { NavSectionId } from "../nav/section-for-path";
import type { NavSection } from "../nav/sections";
import { PHONE_COVER_LANDSCAPE_DOCK_GUTTER_CLASS } from "../prompt/composer-mobile/use-mobile-composer-dock";
import { cn } from "../ui/cn";

interface MobileBottomNavProps {
  /** The rail's sections: the bar shows Chats, Tasks and Explore from them. */
  sections: readonly NavSection[];
  /** The open section, as the rail reads it. */
  active: NavSectionId;
  /** Where a tap on a section goes: the page last open there, or its home. */
  targetFor: (id: NavSectionId) => string;
}

export function MobileBottomNav(props: MobileBottomNavProps) {
  const navigate = useNavigate();
  const { setOpenMobile } = useSidebar();
  const isMobile = useIsMobile();
  const navRef = useRef<HTMLElement>(null);
  const keyboardOpen = useMobileKeyboardTransform(isMobile, navRef, true);
  const counts = useNeedsYou().byZone;
  const activeTab = activeMobileTab(props.active);

  const tabs = mobileTabs(props.sections).map((tab) => {
    const active = tab.id === activeTab;
    const badge = tab.section ? railBadge(tab.section, counts) : null;
    // Menu opens the sheet; the other tabs go where `mobileTabNavigation` says, naming their section as the rail does.
    const onClick = () => {
      const to = mobileTabNavigation(tab, active, tab.section ? props.targetFor(tab.section) : null);
      if (!to) return setOpenMobile(true);
      navigate(to.path, { viewTransition: true, state: to.state });
    };
    return {
      ...tab,
      badge: badge ? (formatUnreadCount(badge.count) ?? (badge.dot ? "•" : null)) : null,
      // The rail names the section ("Tasks, 3 need you"); the bar names its tab.
      ariaLabel: badge ? badge.ariaLabel.replace(/^[^,]*/, tab.label) : tab.label,
      active,
      onClick,
    };
  });

  return (
    // The Duo's cover screen held sideways (`phone-cover-landscape`) insets the bar to the
    // page gutter (24px), so it lines up with the content above instead of hugging the edges.
    <nav
      ref={navRef}
      aria-label="Primary"
      // One attribute instead of three: `inert` takes the whole bar out of the
      // accessibility tree, out of the tab order and out of pointer hit-testing,
      // so no control inside it can be reached while it is parked off-screen.
      inert={keyboardOpen || undefined}
      className={cn(
        "fixed bottom-[calc(var(--app-inset-bottom)+0.75rem)] left-[calc(var(--app-inset-left)+0.75rem)] right-[calc(var(--app-inset-right)+0.75rem)] z-50 flex h-14 items-stretch transition-opacity phone-wide:mx-auto phone-wide:max-w-xl phone-landscape-wide:mx-auto phone-landscape-wide:max-w-2xl duration-[var(--dur-nav-out)] ease-[var(--ease-spring-nav)] motion-reduce:transition-none not-phone:hidden",
        PHONE_COVER_LANDSCAPE_DOCK_GUTTER_CLASS,
        keyboardOpen && "opacity-0",
      )}
    >
      <div className="flex flex-1 items-stretch justify-around gap-0.5 rounded-full border border-border/70 bg-background p-1 shadow-lg">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={tab.onClick}
            aria-current={tab.active ? "page" : undefined}
            aria-label={tab.ariaLabel}
            data-haptic="selection"
            className={cn(
              "flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-full text-[0.6875rem] leading-none font-medium transition-[color,background-color,scale] duration-100 active:scale-95 active:bg-accent",
              tab.active ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <span className="relative">
              <tab.icon className="size-5.5" />
              {tab.badge ? (
                <Badge size="sm" aria-hidden="true" className="absolute -top-1.5 left-3.5 tabular-nums">
                  {tab.badge}
                </Badge>
              ) : null}
            </span>
            <span className="truncate">{tab.label}</span>
          </button>
        ))}
      </div>
    </nav>
  );
}
