import { HugeiconsIcon } from "@hugeicons/react";
import { useMemo } from "react";
import { Activity01Icon, MoreHorizontalIcon, TickDouble02Icon } from "@/components/maia/hugeicons";
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { type RecentsChatLike, unreadChatReceipts } from "@/lib/recents-read-state";
import { useInboxReadStore } from "@/stores/inbox-read-store";

/**
 * The Recents "⋯" menu, shared by the phone header and the desktop list
 * header: Activity (phone only, when there is some), Unread only, Read all.
 */
export function RecentsActionsMenu({
  tasks,
  unreadOnly,
  onUnreadOnlyChange,
  activity,
  className,
}: {
  /** Rows "Read all" acknowledges: the loaded list, not the unread-only view. */
  tasks: readonly RecentsChatLike[];
  unreadOnly: boolean;
  onUnreadOnlyChange: (next: boolean) => void;
  activity?: { open: boolean; onOpenChange: (next: boolean) => void } | undefined;
  className?: string;
}) {
  const readAt = useInboxReadStore((state) => state.readAt);
  const receipts = useMemo(() => unreadChatReceipts(tasks, readAt), [tasks, readAt]);
  const markAll = () => useInboxReadStore.getState().markAllRead(receipts);

  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label="More actions"
          className={cn("shrink-0 rounded-full", className)}
        >
          <HugeiconsIcon icon={MoreHorizontalIcon} strokeWidth={2} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-52">
        {activity && (
          <DropdownMenuCheckboxItem checked={activity.open} onCheckedChange={(next) => activity.onOpenChange(next)}>
            <HugeiconsIcon icon={Activity01Icon} strokeWidth={2} />
            Activity
          </DropdownMenuCheckboxItem>
        )}
        <DropdownMenuCheckboxItem checked={unreadOnly} onCheckedChange={(next) => onUnreadOnlyChange(next)}>
          Unread only
        </DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={receipts.length === 0} onSelect={markAll}>
          <HugeiconsIcon icon={TickDouble02Icon} strokeWidth={2} />
          {receipts.length > 0 ? `Read all (${receipts.length})` : "Read all"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
