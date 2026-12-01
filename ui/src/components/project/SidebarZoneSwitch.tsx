import { Badge } from "../ui";
import { cn } from "../ui/cn";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { ChatUnreadDot } from "./chat-status-marker";
import {
  segmentedItemVariants,
  segmentedThumbVariants,
  segmentedTrackVariants,
} from "./responsibility-segmented-control";
import { formatUnreadCount } from "./sidebar-navigation-helpers";
import { type SidebarZone, type ZoneCounts, zoneBadge } from "./sidebar-zone";

const ZONES: readonly { value: SidebarZone; label: string }[] = [
  { value: "tasks", label: "Tasks" },
  { value: "messages", label: "Chats" },
];

/**
 * The switch under the search field: Tasks (where the work is) or Messages (where the people are).
 * It is the same segmented control as Agent | Human on My tasks (one track, one sliding thumb), and
 * both segments keep their count visible so something new on the other side shows without switching.
 */
export function SidebarZoneSwitch({
  zone,
  counts,
  onSelect,
  className,
}: {
  zone: SidebarZone;
  counts: ZoneCounts;
  onSelect: (zone: SidebarZone) => void;
  className?: string;
}) {
  return (
    <div className={cn("px-2 pb-1 phone:px-3 group-data-[collapsible=icon]:hidden", className)}>
      <ToggleGroup
        type="single"
        value={zone}
        onValueChange={(next) => {
          if (next === "tasks" || next === "messages") onSelect(next);
        }}
        aria-label="Sidebar"
        className={cn(segmentedTrackVariants({ size: "default" }), "w-full")}
      >
        <span
          aria-hidden="true"
          className={segmentedThumbVariants({ size: "default" })}
          style={{ transform: `translateX(${zone === "messages" ? 100 : 0}%)` }}
        />
        {ZONES.map(({ value, label }) => {
          const badge = zoneBadge(value, counts);
          const text = formatUnreadCount(badge.count);
          return (
            <ToggleGroupItem
              key={value}
              value={value}
              aria-label={badge.ariaLabel}
              className={cn(segmentedItemVariants({ size: "default" }), "gap-1.5")}
            >
              <span className="truncate">{label}</span>
              {text ? (
                <Badge size="sm" aria-hidden="true" className="tabular-nums">
                  {text}
                </Badge>
              ) : badge.dot ? (
                <ChatUnreadDot />
              ) : null}
            </ToggleGroupItem>
          );
        })}
      </ToggleGroup>
    </div>
  );
}
