import { RefreshCwIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui";
// The collapsed-stack rules are shared with the chat-activity pill.
import "./chat-activity-toast.css";

/** Class Sonner puts on the toast row, so the shared stacked styling in chat-activity-toast.css applies to this pill. */
export const APP_UPDATE_TOAST_CLASS = "app-update-toast";

/**
 * The app's <Toaster> renders outside `.style-mira`, so the Button's Mira variant and
 * size rules (and their focus ring) never reach this pill; the classes below are its
 * only styling, and the focus ring is restored explicitly for keyboard users.
 */
const FOCUS_RING = "focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30";

interface AppUpdateToastProps {
  onReload: () => void;
  onDismiss: () => void;
}

/**
 * Compact one-line pill for "a new Awesomic build is ready": reload icon,
 * "Awesomic · Update ready", an outline Reload button and a quiet dismiss — the
 * same look as the chat-activity pill (`chat-activity-toast.tsx`). Rendered through
 * `toast.custom`, so Sonner keeps positioning, safe-area offsets and dismissal; this
 * component owns only the visuals. On desktop the pill hugs its fixed text, so the
 * line never clips; on phones it spans the toaster's width and Reload grows to a 32px
 * touch target.
 */
export function AppUpdateToast({ onReload, onDismiss }: AppUpdateToastProps) {
  return (
    <div
      data-slot="app-update-toast"
      className="ml-auto flex w-fit max-w-full items-center gap-2.5 rounded-full border border-border bg-popover py-2 pr-2 pl-2.5 text-popover-foreground shadow-lg shadow-black/5 max-sm:w-full dark:shadow-black/40"
    >
      <span
        aria-hidden="true"
        className="grid size-7.5 flex-none place-items-center rounded-full bg-gradient-to-b from-muted/30 to-muted text-foreground/75 ring-1 ring-border outline-1 outline-offset-2 outline-border/60"
      >
        <RefreshCwIcon className="size-3.5" />
      </span>
      {/* Phones narrower than 375px can't fit the full line beside Reload and ×, so they get
          the short form instead of a clipped brand. */}
      <p className="flex min-w-0 flex-auto text-sm">
        <span className="flex min-w-0 max-[375px]:hidden">
          <span className="flex-none font-semibold">Awesomic</span>
          <span className="min-w-0 truncate whitespace-pre text-muted-foreground"> · Update ready</span>
        </span>
        <span className="hidden min-w-0 truncate font-semibold max-[375px]:inline">Update ready</span>
      </p>
      <Button
        type="button"
        variant="outline"
        aria-label="Reload Awesomic"
        className={`h-7 rounded-full border border-border bg-popover px-3 text-xs font-medium shadow-xs hover:bg-muted max-sm:h-8 dark:bg-popover dark:hover:bg-muted ${FOCUS_RING}`}
        onClick={onReload}
      >
        Reload
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label="Dismiss update notice"
        // Visible size matches the chat-activity pill; the invisible after: box widens the tap target to 36px.
        className={`relative size-6 rounded-full border border-transparent text-muted-foreground/70 after:absolute after:-inset-1.5 hover:text-foreground ${FOCUS_RING}`}
        onClick={onDismiss}
      >
        <XIcon className="size-3" />
      </Button>
    </div>
  );
}
