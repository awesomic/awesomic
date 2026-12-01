import { Pin } from "lucide-react";
import { useState } from "react";
import {
  DuplicateIcon,
  ExternalLinkIcon,
  MoreHorizontalIcon,
  OpenInTabIcon,
  PencilIcon,
  TrashIcon,
} from "@/components/icons";
import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { displayPaths } from "@/lib/display-paths";
import { TABLET_TOUCH_ICON_BUTTON } from "@/lib/tablet-touch";
import { useTabsStore } from "@/stores/tabs-store";
import { chatStarLabel } from "./ChatStarButton";

interface ProjectChatRowMenuProps {
  title: string;
  /** `/tasks/:id` path the "Open in new tab" action opens as a Studio tab. */
  href: string;
  /** Whether the signed-in person starred this chat. */
  pinned: boolean;
  onTogglePinned: () => void;
  onRename: () => void;
  onDuplicate: () => void | Promise<void>;
  onDelete: () => void | Promise<void>;
  /** Reflect open state to the row so the trigger stays visible while the menu is open. */
  onOpenChange: (open: boolean) => void;
}

export function ProjectChatRowMenu({
  title,
  href,
  pinned,
  onTogglePinned,
  onRename,
  onDuplicate,
  onDelete,
  onOpenChange,
}: ProjectChatRowMenuProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const openTab = useTabsStore((state) => state.openTab);

  const handleDuplicate = async () => {
    if (duplicating) return;
    setDuplicating(true);
    try {
      await onDuplicate();
    } finally {
      setDuplicating(false);
    }
  };

  // The confirm Dialog is a sibling of the menu (not nested inside it): a modal
  // Dialog mounted inside a Radix DropdownMenu races the menu's pointer-events
  // teardown on close and can leave `pointer-events: none` stuck on <body>.
  return (
    <>
      <DropdownMenu modal={false} onOpenChange={onOpenChange}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            aria-label={`Chat ${displayPaths(title)} actions`}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            title="Chat actions"
            className={cn("text-muted-foreground hover:text-foreground", TABLET_TOUCH_ICON_BUTTON)}
          >
            <MoreHorizontalIcon className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={4}
          // Sized to its labels: Mira's menu min-width outranks a min-w utility,
          // and the trigger-wide default would cut "Open in new tab" short.
          className="w-max"
          onPointerDown={(event) => event.stopPropagation()}
        >
          <DropdownMenuItem onSelect={onTogglePinned} className="gap-2">
            <Pin className={cn(pinned && "fill-current")} />
            <span className="flex-1 truncate">{chatStarLabel(pinned)}</span>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onRename} className="gap-2">
            <PencilIcon />
            <span className="flex-1 truncate">Rename</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={duplicating}
            onSelect={(event) => {
              // Keep the menu open so the disabled/loading state is visible.
              event.preventDefault();
              void handleDuplicate();
            }}
            className="gap-2"
          >
            <DuplicateIcon />
            <span className="flex-1 truncate">{duplicating ? "Duplicating…" : "Duplicate"}</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => {
              openTab({ kind: "chat", path: href, title });
            }}
            className="gap-2"
          >
            <OpenInTabIcon />
            <span className="flex-1 truncate">Open in new tab</span>
          </DropdownMenuItem>
          <DropdownMenuItem asChild className="gap-2">
            <a href={href} target="_blank" rel="noopener noreferrer" onClick={(event) => event.stopPropagation()}>
              <ExternalLinkIcon />
              <span className="flex-1 truncate">Open in browser</span>
            </a>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => setConfirmOpen(true)}
            className="gap-2 text-destructive focus:text-destructive"
          >
            <TrashIcon />
            <span className="flex-1 truncate">Delete</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`Delete "${displayPaths(title)}"?`}
        confirmLabel="Delete"
        destructive
        onConfirm={() => void onDelete()}
      />
    </>
  );
}
