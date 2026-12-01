import { Pin } from "lucide-react";
import { useState } from "react";
import { MoreHorizontalIcon, PencilIcon, TrashIcon } from "@/components/icons";
import {
  Delete02Icon,
  MoreHorizontalIcon as MaiaMoreHorizontalIcon,
  PencilEdit02Icon,
  PinIcon,
} from "@/components/maia/hugeicons";
import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  ScopedIcon,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";

interface ProjectActionsMenuProps {
  projectName: string;
  onRename: () => void;
  onDelete: () => void | Promise<void>;
  onOpenChange?: (open: boolean) => void;
  /** Overrides the confirm-dialog body when deletion is not the default archive. */
  deleteDescription?: string;
  /** Native tooltip on the kebab. The accessible name stays `<name> actions`. */
  actionsLabel?: string;
  className?: string;
  /** Pin / Unpin as the menu's first item, for a row too narrow to show the pin button (a phone list). */
  pin?: { pinned: boolean; onToggle: () => void };
}

export function ProjectActionsMenu({
  projectName,
  onRename,
  onDelete,
  onOpenChange,
  deleteDescription = "It will be archived and removed from your projects list.",
  actionsLabel = "Project actions",
  className,
  pin,
}: ProjectActionsMenuProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);

  return (
    <>
      <DropdownMenu modal={false} {...(onOpenChange ? { onOpenChange } : {})}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            aria-label={`${projectName} actions`}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            title={actionsLabel}
            className={cn("size-7 text-muted-foreground hover:text-foreground", className)}
          >
            <ScopedIcon lucide={MoreHorizontalIcon} hugeicons={MaiaMoreHorizontalIcon} className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={4}
          className="min-w-44"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          {pin ? (
            <DropdownMenuItem onSelect={pin.onToggle} className="gap-2">
              <ScopedIcon lucide={Pin} hugeicons={PinIcon} />
              <span className="flex-1 truncate">{pin.pinned ? "Unpin" : "Pin"}</span>
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem onSelect={onRename} className="gap-2">
            <ScopedIcon lucide={PencilIcon} hugeicons={PencilEdit02Icon} />
            <span className="flex-1 truncate">Rename</span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => setConfirmOpen(true)}
            className="gap-2 text-destructive focus:text-destructive"
          >
            <ScopedIcon lucide={TrashIcon} hugeicons={Delete02Icon} />
            <span className="flex-1 truncate">Delete</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <span
        className="contents"
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          title={`Delete "${projectName}"?`}
          description={deleteDescription}
          confirmLabel="Delete"
          destructive
          onConfirm={() => void onDelete()}
        />
      </span>
    </>
  );
}
