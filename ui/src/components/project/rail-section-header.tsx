import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { Badge, Button, SidebarMenuButton } from "../ui";
import { cn } from "../ui/cn";
import { CollapsibleTrigger } from "../ui/collapsible";
import { formatUnreadCount } from "./sidebar-navigation-helpers";

/**
 * The header row of a collapsible rail section (Recents, Direct messages, Groups, Threads): icon, name,
 * then one right-aligned cluster of count and chevron. The cluster is a single flex row centred on the
 * row, so the count and the chevron share a centre line and can never overlap; the name's padding
 * reserves exactly the room the cluster takes.
 *
 * The count sits in a fixed 20px slot whose centre is the same vertical line as the unread dot at the
 * end of every chat row below (the row's `pr-9`), so counts and dots read as one column.
 */
export function RailSectionHeader({
  icon,
  label,
  tooltip,
  open,
  onToggle,
  active = false,
  onOpen,
  count = 0,
  countLabel,
}: {
  icon: ReactNode;
  label: string;
  tooltip: string;
  open: boolean;
  onToggle: (open: boolean) => void;
  active?: boolean;
  /** Clicking the name; without it the whole row folds the section. */
  onOpen?: () => void;
  count?: number;
  /** Spoken form of the count, e.g. "3 unread messages". */
  countLabel?: string;
}) {
  const text = formatUnreadCount(count);
  return (
    // Own box, so the cluster centres on the header row and not on the section's whole list below it.
    <div className="relative">
      <SidebarMenuButton
        tooltip={tooltip}
        isActive={active}
        onClick={onOpen ?? (() => onToggle(!open))}
        className="pr-12 phone:h-11 phone:pr-16 phone:text-sm not-phone:pointer-coarse:h-10 not-phone:pointer-coarse:pr-16 not-phone:pointer-coarse:text-sm phone:data-[active=true]:bg-transparent [&>svg]:size-3.5 phone:[&>svg]:size-4 not-phone:pointer-coarse:[&>svg]:size-4"
      >
        {icon}
        <span className="truncate group-data-[collapsible=icon]:hidden">{label}</span>
      </SidebarMenuButton>
      <div className="pointer-events-none absolute inset-y-0 right-1 flex items-center gap-1.5 phone:gap-0.5 group-data-[collapsible=icon]:hidden">
        <span className="flex w-5 shrink-0 justify-center phone:-mr-1">
          {text ? (
            <Badge size="sm" aria-label={countLabel ?? `${count} unread`} className="tabular-nums">
              {text}
            </Badge>
          ) : null}
        </span>
        <CollapsibleTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={`${open ? "Collapse" : "Expand"} ${label}`}
            // `!` because Mira's button size and ghost-hover rules sit outside the utilities layer.
            className={cn(
              "pointer-events-auto phone:size-11! not-phone:pointer-coarse:size-10! text-muted-foreground not-phone:hover:bg-sidebar-accent! hover:text-sidebar-foreground! phone:hover:bg-transparent! phone:aria-expanded:bg-transparent!",
            )}
            onClick={() => onToggle(!open)}
          >
            <ChevronRight className={cn("size-3.5 phone:size-4.5 transition-transform", open && "rotate-90")} />
          </Button>
        </CollapsibleTrigger>
      </div>
    </div>
  );
}
