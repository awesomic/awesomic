import { MessageSquareIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui";
import "./chat-activity-toast.css";

/** Class Sonner puts on the toast row, so the stacked styling in chat-activity-toast.css applies to these pills only. */
export const CHAT_ACTIVITY_TOAST_CLASS = "chat-activity-toast";

/**
 * The app's <Toaster> renders outside `.style-mira`, so the Button's Mira variant and
 * size rules (and their focus ring) never reach this pill; the classes below are its
 * only styling, and the focus ring is restored explicitly for keyboard users.
 */
const FOCUS_RING = "focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30";

interface ChatActivityToastProps {
  title: string;
  onOpen: () => void;
  onDismiss: () => void;
}

/**
 * Compact one-line pill for "new activity in a followed chat": chat icon,
 * "<chat> · New activity", an outline Open button and a quiet dismiss.
 * Rendered through `toast.custom`, so Sonner keeps positioning, stacking,
 * hover-pause and auto-dismiss; this component owns only the visuals.
 */
export function ChatActivityToast({ title, onOpen, onDismiss }: ChatActivityToastProps) {
  return (
    <div
      data-slot="chat-activity-toast"
      className="ml-auto flex w-85 max-w-full items-center gap-2.5 rounded-full border border-border bg-popover py-2 pr-2 pl-2.5 text-popover-foreground shadow-lg shadow-black/5 dark:shadow-black/40"
    >
      <span
        aria-hidden="true"
        className="grid size-7.5 flex-none place-items-center rounded-full bg-gradient-to-b from-muted/30 to-muted text-foreground/75 ring-1 ring-border outline-1 outline-offset-2 outline-border/60"
      >
        <MessageSquareIcon className="size-3.5" />
      </span>
      <p className="flex min-w-0 flex-1 text-sm">
        <span className="min-w-0 truncate font-semibold">{title}</span>
        <span className="flex-none whitespace-pre text-muted-foreground"> · New activity</span>
      </p>
      <Button
        type="button"
        variant="outline"
        aria-label={`Open ${title}`}
        className={`h-7 rounded-full border border-border bg-popover px-3 text-xs font-medium shadow-xs hover:bg-muted dark:bg-popover dark:hover:bg-muted ${FOCUS_RING}`}
        onClick={onOpen}
      >
        Open
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label="Dismiss notification"
        className={`size-6 rounded-full border border-transparent text-muted-foreground/70 hover:text-foreground ${FOCUS_RING}`}
        onClick={onDismiss}
      >
        <XIcon className="size-3" />
      </Button>
    </div>
  );
}
