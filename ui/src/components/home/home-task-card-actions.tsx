import { Archive, CircleCheck, Copy, ExternalLink, FolderOpen, Mail, MailOpen, MoreHorizontal } from "lucide-react";
import { useRef, useState } from "react";
import type { HomeColumn, HomeTask } from "@/api/home";
import type { HumanMoveOptions } from "@/api/human-task";
import { OpenInTabIcon } from "@/components/icons";
import {
  ArrowUpRight01Icon,
  Copy01Icon,
  Folder01Icon,
  Mail01Icon,
  MailOpen01Icon,
  MoreHorizontalIcon,
} from "@/components/maia/hugeicons";
import { copyWithToast } from "@/components/shared/copy-toast";
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Separator,
  useIsMobile,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { MOBILE_MENU_CONTENT_CLASS, MOBILE_MENU_TRIGGER_CLASS } from "@/components/ui/mobile-menu";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import { displayPaths } from "@/lib/display-paths";
import { isMarketplaceTask, moveMenuEntries } from "@/lib/home-task-moves";
import { formatRelativeDate } from "@/lib/relative-date";
import { chatTabTarget } from "@/lib/tab-targets";
import { useTabsStore } from "@/stores/tabs-store";
import { HOME_COLUMN_PRESENTATION } from "./home-column-presentation";
import { useHomeTaskArchive } from "./home-task-archive-context";
import { TaskAssigneeChip } from "./home-task-presentation";
import { HOME_TASK_MENU_CHANGE_EVENT } from "./use-home";
import type { HomeCardDragSurface } from "./use-home-card-drag";

/** A movable card's affordances: the owning system's answers, the move itself and the drag surface. */
export interface HomeTaskMove {
  options: HumanMoveOptions;
  onMove: (column: HomeColumn) => void;
  /** Null where the pointer cannot drag (touch): "Move to" in the menu is the path there. */
  dragSurface: HomeCardDragSurface | null;
}

interface HomeTaskCardMenuProps {
  task: HomeTask;
  previousWorkspaceUrl: string | null | undefined;
  /** Null hides the "Move to" entries: no answer from the Marketplace yet, or not a Marketplace task. */
  move: HomeTaskMove | null;
  onOpen: (task: HomeTask) => void;
  onToggleRead: (task: HomeTask) => void;
  onOpenPreviousWorkspace: (task: HomeTask, url: string | null) => void;
}

/** A move's menu icon and label, the same on desktop and phone: "Mark as done", "Move to on hold". */
function moveIcon(column: HomeColumn): typeof Copy {
  return column === "done" ? CircleCheck : HOME_COLUMN_PRESENTATION[column].icon;
}

function moveLabel(column: HomeColumn): string {
  return column === "done" ? "Mark as done" : `Move to ${HOME_COLUMN_PRESENTATION[column].label.toLowerCase()}`;
}

/** The card's "More actions" menu: open, read state, copy link, previous workspace and "Move to". */
export function HomeTaskCardMenu({
  task,
  previousWorkspaceUrl,
  move,
  onOpen,
  onToggleRead,
  onOpenPreviousWorkspace,
}: HomeTaskCardMenuProps) {
  const phone = useIsMobile();
  const archive = useHomeTaskArchive(task);
  const entries = move ? moveMenuEntries(move.options) : [];
  const copyLink = () => {
    const url = new URL(`/tasks/${encodeURIComponent(task.id)}`, window.location.href).href;
    void copyWithToast(url, "Task link copied");
  };
  const announce = (open: boolean) =>
    window.dispatchEvent(new CustomEvent(HOME_TASK_MENU_CHANGE_EVENT, { detail: { taskId: task.id, open } }));
  if (phone) {
    return (
      <HomeTaskActionSheet
        task={task}
        previousWorkspaceUrl={previousWorkspaceUrl}
        move={move}
        onOpen={onOpen}
        onToggleRead={onToggleRead}
        onOpenPreviousWorkspace={onOpenPreviousWorkspace}
        onCopyLink={copyLink}
        onArchive={archive}
        onOpenChange={announce}
      />
    );
  }
  return (
    // Not modal: "Move to Done" opens the rating dialog as the menu closes, and a modal menu's
    // pointer-events teardown can race it and leave the page unclickable (see canvas/FolderMenu.tsx).
    <DropdownMenu modal={false} onOpenChange={announce}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`More actions for ${displayPaths(task.title)}`}
          className={cn(MENU_TRIGGER_CLASS, MOBILE_MENU_TRIGGER_CLASS)}
        >
          <ScopedIcon lucide={MoreHorizontal} hugeicons={MoreHorizontalIcon} className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className={cn("min-w-52", MOBILE_MENU_CONTENT_CLASS)}>
        {/* Moves first, as on the phone's sheet. */}
        {move && entries.length > 0 && (
          <>
            {entries.map((entry) => {
              const Icon = moveIcon(entry.column);
              return (
                // A blocked target stays selectable, so a keyboard user hears the reason too.
                <DropdownMenuItem
                  key={entry.column}
                  aria-disabled={entry.blocked || undefined}
                  className={cn("gap-2", entry.blocked && "text-muted-foreground")}
                  onSelect={() => move.onMove(entry.column)}
                >
                  <Icon aria-hidden className="size-3.5 self-start mt-0.5 shrink-0 text-muted-foreground" />
                  <span className="flex min-w-0 flex-col">
                    <span className="whitespace-nowrap">{moveLabel(entry.column)}</span>
                    {entry.reason && <span className="text-xs text-muted-foreground">{entry.reason}</span>}
                  </span>
                </DropdownMenuItem>
              );
            })}
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuItem className="gap-2 whitespace-nowrap" onSelect={() => onOpen(task)}>
          <ScopedIcon lucide={FolderOpen} hugeicons={Folder01Icon} className="size-3.5 text-muted-foreground" />
          Open
        </DropdownMenuItem>
        {/* Desktop only: the phone has no tab strip. */}
        <DropdownMenuItem
          className="gap-2 whitespace-nowrap"
          onSelect={() => useTabsStore.getState().openTab(chatTabTarget(task))}
        >
          <OpenInTabIcon aria-hidden className="size-3.5 text-muted-foreground" />
          Open in new tab
        </DropdownMenuItem>
        <DropdownMenuItem className="gap-2 whitespace-nowrap" onSelect={() => onToggleRead(task)}>
          {task.unread ? (
            <ScopedIcon lucide={MailOpen} hugeicons={MailOpen01Icon} className="size-3.5 text-muted-foreground" />
          ) : (
            <ScopedIcon lucide={Mail} hugeicons={Mail01Icon} className="size-3.5 text-muted-foreground" />
          )}
          {task.unread ? "Mark as read" : "Mark as unread"}
        </DropdownMenuItem>
        <DropdownMenuItem className="gap-2 whitespace-nowrap" onSelect={copyLink}>
          <ScopedIcon lucide={Copy} hugeicons={Copy01Icon} className="size-3.5 text-muted-foreground" />
          Copy link
        </DropdownMenuItem>
        {isMarketplaceTask(task) && (
          <DropdownMenuItem
            className="gap-2 whitespace-nowrap"
            disabled={!previousWorkspaceUrl}
            title={previousWorkspaceUrl ? undefined : "Available in the connected workspace"}
            onSelect={() => onOpenPreviousWorkspace(task, previousWorkspaceUrl ?? null)}
          >
            <ScopedIcon
              lucide={ExternalLink}
              hugeicons={ArrowUpRight01Icon}
              className="size-3.5 text-muted-foreground"
            />
            Open in your previous workspace
          </DropdownMenuItem>
        )}
        {archive && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem className="gap-2 whitespace-nowrap" onSelect={archive}>
              <Archive aria-hidden className="size-3.5 text-muted-foreground" />
              Archive
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The "…" trigger: small on screen, with a ::after that gives it a 44px hit area. */
const MENU_TRIGGER_CLASS = "relative size-6! min-h-0! min-w-0! after:absolute after:-inset-2.5 after:content-['']";

/**
 * The phone's version of the card menu: a bottom sheet naming the task, its moves first (the
 * reason a person opens it on a phone), then the rest. Same actions as the desktop menu.
 */
function HomeTaskActionSheet({
  task,
  previousWorkspaceUrl,
  move,
  onOpen,
  onToggleRead,
  onOpenPreviousWorkspace,
  onCopyLink,
  onArchive,
  onOpenChange,
}: HomeTaskCardMenuProps & {
  onCopyLink: () => void;
  onArchive: (() => void) | null;
  onOpenChange: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // Set when the chosen action takes focus somewhere else (a dialog, another page), so closing the
  // sheet does not pull it back to "…".
  const focusLeavesRef = useRef(false);
  const entries = move ? moveMenuEntries(move.options) : [];
  const change = (next: boolean) => {
    setOpen(next);
    onOpenChange(next);
  };
  // Close first, then act: "Move to Done" opens the rating dialog, which must not open under the sheet.
  const run =
    (action: () => void, { focusLeaves = false } = {}) =>
    () => {
      focusLeavesRef.current = focusLeaves;
      change(false);
      action();
    };
  return (
    <Drawer direction="bottom" open={open} onOpenChange={change}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={`More actions for ${displayPaths(task.title)}`}
        ref={triggerRef}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={cn(MENU_TRIGGER_CLASS, MOBILE_MENU_TRIGGER_CLASS)}
        onClick={() => {
          focusLeavesRef.current = false;
          change(true);
        }}
      >
        <ScopedIcon lucide={MoreHorizontal} hugeicons={MoreHorizontalIcon} className="size-4" />
      </Button>
      <DrawerContent
        className="max-h-[85dvh]"
        // The trigger sits outside the drawer's own trigger slot, so focus comes back to it by hand.
        // A card that moved away has no trigger left; focus then stays where the browser puts it.
        onCloseAutoFocus={(event) => {
          if (focusLeavesRef.current) {
            event.preventDefault();
            return;
          }
          if (!triggerRef.current?.isConnected) return;
          event.preventDefault();
          triggerRef.current.focus({ preventScroll: true });
        }}
      >
        <DrawerHeader className="gap-1.5 text-left!">
          <DrawerTitle className="line-clamp-2 text-base font-semibold">{task.title}</DrawerTitle>
          <DrawerDescription asChild>
            <div className="flex min-w-0 items-center gap-1.5">
              <TaskAssigneeChip task={task} />
              <span aria-hidden className="text-muted-foreground">
                ·
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">{formatRelativeDate(task.lastActivityAt)}</span>
            </div>
          </DrawerDescription>
        </DrawerHeader>
        <div className="flex flex-col overflow-y-auto px-2 pb-[calc(var(--app-inset-bottom)+1rem)]">
          {entries.length > 0 && (
            <>
              <Separator className="mx-2 mb-1 w-auto!" />
              {entries.map((entry) => (
                <SheetAction
                  key={entry.column}
                  icon={moveIcon(entry.column)}
                  label={moveLabel(entry.column)}
                  detail={entry.reason}
                  muted={entry.blocked}
                  // A blocked move only announces its reason, so focus comes back to "…".
                  onSelect={run(() => move?.onMove(entry.column), { focusLeaves: !entry.blocked })}
                />
              ))}
            </>
          )}
          <Separator className="mx-2 my-1 w-auto!" />
          <SheetAction icon={FolderOpen} label="Open" onSelect={run(() => onOpen(task), { focusLeaves: true })} />
          <SheetAction
            icon={task.unread ? MailOpen : Mail}
            label={task.unread ? "Mark as read" : "Mark as unread"}
            onSelect={run(() => onToggleRead(task))}
          />
          <SheetAction icon={Copy} label="Copy link" onSelect={run(onCopyLink)} />
          {isMarketplaceTask(task) && (
            <SheetAction
              icon={ExternalLink}
              label="Open in your previous workspace"
              detail={previousWorkspaceUrl ? null : "Available in the connected workspace"}
              disabled={!previousWorkspaceUrl}
              onSelect={run(() => onOpenPreviousWorkspace(task, previousWorkspaceUrl ?? null))}
            />
          )}
          {onArchive && (
            <>
              <Separator className="mx-2 my-1 w-auto!" />
              <SheetAction icon={Archive} label="Archive" onSelect={run(onArchive)} />
            </>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  );
}

function SheetAction(props: {
  icon: typeof Copy;
  label: string;
  detail?: string | null;
  muted?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}) {
  const Icon = props.icon;
  return (
    <Button
      type="button"
      variant="ghost"
      disabled={props.disabled}
      // A blocked move stays pressable, so its reason is heard and the owning system answers.
      aria-disabled={props.muted || undefined}
      className={cn(
        "h-auto! min-h-11 justify-start gap-3 px-3! py-2 text-base font-normal whitespace-normal",
        props.muted && "text-muted-foreground",
      )}
      onClick={props.onSelect}
    >
      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-col text-left">
        <span>{props.label}</span>
        {props.detail && <span className="text-xs text-muted-foreground">{props.detail}</span>}
      </span>
    </Button>
  );
}
