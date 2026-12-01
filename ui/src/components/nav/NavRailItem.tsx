import type { ComponentType, ReactNode } from "react";
import { Link } from "react-router-dom";
import { formatUnreadCount } from "../project/sidebar-navigation-helpers";
import type { ZoneBadge } from "../project/sidebar-zone";
import { Badge, Button, Tooltip, TooltipContent, TooltipTrigger } from "../ui";

export const railItemClass =
  "group/rail-item app-region-no-drag inline-flex !h-auto w-full flex-col items-center justify-center !gap-0.5 rounded-lg !px-0 !py-1 font-normal text-sidebar-foreground/70 hover:!bg-transparent aria-expanded:!bg-transparent focus-visible:ring-2 focus-visible:ring-sidebar-ring data-[active=true]:text-sidebar-foreground";

/**
 * What is waiting in a section, on the corner of its icon: a solid red count, or a dot when only plain
 * unread remain. Solid and ringed in the rail's own colour, so it reads over any icon and over the hover
 * and active backgrounds instead of melting into them.
 */
function RailBadge({ badge }: { badge: ZoneBadge }) {
  const text = formatUnreadCount(badge.count);
  if (text) {
    // The same Badge, size and colour as the counts in the panel (Recents, Direct messages).
    return (
      <Badge size="sm" aria-hidden="true" className="absolute -top-1.5 -right-2 tabular-nums ring-2 ring-sidebar">
        {text}
      </Badge>
    );
  }
  if (badge.dot) {
    return (
      <span
        aria-hidden="true"
        className="absolute -top-0.5 -right-1 size-2.5 rounded-full bg-primary ring-2 ring-sidebar"
      />
    );
  }
  return null;
}

/** The icon square, the part that lights up on hover and when the section is open. */
export function RailIcon({
  icon: Icon,
  active,
  badge,
  children,
}: {
  icon?: ComponentType<{ className?: string }>;
  active?: boolean;
  badge?: ZoneBadge | null;
  children?: ReactNode;
}) {
  return (
    <span
      data-active={active ? "true" : undefined}
      className="relative flex size-8 items-center justify-center rounded-lg transition-colors group-hover/rail-item:bg-foreground/4 group-focus-visible/rail-item:bg-foreground/4 data-[active=true]:bg-foreground/6"
    >
      {Icon ? <Icon className="size-4.5" /> : children}
      {badge ? <RailBadge badge={badge} /> : null}
    </span>
  );
}

export function RailLabel({ children }: { children: ReactNode }) {
  // The open section is shown by its frame and its text colour; the weight stays the same.
  return <span className="text-nav-rail font-medium whitespace-nowrap">{children}</span>;
}

/** One section of the rail: a link, so Ctrl/Cmd-click and middle-click open it in a new tab. */
export function NavRailLink({
  to,
  label,
  railLabel,
  shortcut,
  icon,
  active,
  badge,
  onClick,
  state,
  onPreload,
}: {
  to: string;
  /** The full name: the tooltip and the accessible name. */
  label: string;
  /** The shorter name printed under the icon, when there is one. */
  railLabel?: string | undefined;
  /** Shown beside the name in the tooltip, e.g. `⌘2`. */
  shortcut?: string | undefined;
  icon: ComponentType<{ className?: string }>;
  active: boolean;
  badge: ZoneBadge | null;
  onClick?: () => void;
  /** History state for the navigation, e.g. the section it opens. */
  state?: unknown;
  /** Called when the pointer or focus arrives, so the section's code is already loaded when it is clicked. */
  onPreload?: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Link
          onPointerEnter={onPreload}
          onFocus={onPreload}
          to={to}
          state={state}
          viewTransition
          aria-current={active ? "page" : undefined}
          aria-label={badge?.ariaLabel ?? label}
          data-active={active ? "true" : undefined}
          className={railItemClass}
          onClick={onClick}
        >
          <RailIcon icon={icon} active={active} badge={badge} />
          <RailLabel>{railLabel ?? label}</RailLabel>
        </Link>
      </TooltipTrigger>
      <TooltipContent side="right" sideOffset={8}>
        {label}
        {shortcut ? <span className="ml-2 opacity-70">{shortcut}</span> : null}
      </TooltipContent>
    </Tooltip>
  );
}

/** A rail item that is not a section: it opens a document or a dialog instead of changing the panel. */
export function NavRailAction({
  label,
  railLabel,
  icon,
  href,
  onClick,
  disabled,
  hint,
}: {
  label: string;
  railLabel?: string;
  icon: ComponentType<{ className?: string }>;
  /** Opens in a new tab, so a page the app does not serve itself never replaces the app. */
  href?: string;
  onClick?: () => void;
  disabled?: boolean;
  /** Replaces the tooltip text, e.g. to say why the item is disabled. */
  hint?: string;
}) {
  const body = (
    <>
      <RailIcon icon={icon} />
      <RailLabel>{railLabel ?? label}</RailLabel>
    </>
  );
  return (
    <Tooltip>
      {/* A disabled button takes no pointer events, so the tooltip hangs on a wrapper. */}
      <TooltipTrigger asChild>
        <span className="block w-full">
          {href ? (
            <a href={href} target="_blank" rel="noreferrer" className={railItemClass} aria-label={label}>
              {body}
            </a>
          ) : (
            <Button variant="ghost" className={railItemClass} aria-label={label} onClick={onClick} disabled={disabled}>
              {body}
            </Button>
          )}
        </span>
      </TooltipTrigger>
      <TooltipContent side="right" sideOffset={8}>
        {hint ?? label}
      </TooltipContent>
    </Tooltip>
  );
}
