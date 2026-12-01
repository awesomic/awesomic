import { cva } from "class-variance-authority";
import { Pin } from "lucide-react";
import { Button, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { displayPaths } from "@/lib/display-paths";
import { TABLET_TOUCH_ICON_BUTTON } from "@/lib/tablet-touch";

/**
 * Hover-to-reveal for an unstarred chat; a starred chat always shows its star.
 * A touch screen cannot hover, so there the star always shows.
 */
const chatStarButtonVariants = cva(["text-muted-foreground hover:text-foreground", TABLET_TOUCH_ICON_BUTTON], {
  variants: {
    pinned: {
      true: "",
      false:
        "opacity-0 focus-visible:opacity-100 group-hover/chat-row:opacity-100 group-focus-within/chat-row:opacity-100 pointer-coarse:opacity-100",
    },
  },
});

export function chatStarLabel(pinned: boolean): string {
  return pinned ? "Unpin" : "Pin";
}

/**
 * The star beside a chat's date in the desktop project list. It lives inside
 * a clickable row, so it keeps its press to itself.
 */
export function ChatStarButton({
  title,
  pinned,
  onToggle,
  className,
}: {
  title: string;
  pinned: boolean;
  onToggle: () => void;
  className?: string;
}) {
  const label = chatStarLabel(pinned);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          type="button"
          // The label names the state, so no aria-pressed: it would be announced twice.
          aria-label={`${label}: ${displayPaths(title)}`}
          onPointerDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
          className={cn(chatStarButtonVariants({ pinned }), className)}
        >
          <Pin className={cn("size-3.5", pinned && "fill-current")} />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
