import { Pin } from "lucide-react";
import { PinIcon } from "@/components/maia/hugeicons";
import { ScopedIcon, useDesignStyle } from "@/components/ui";
import { cn } from "@/components/ui/cn";

/**
 * The star and `…` beside it, sized for a thumb: on a phone they also grow
 * their icons; on a tablet (a finger, not a phone) the 40px square is enough.
 */
export const TOUCH_ACTION_BUTTON_CLASSNAME = "phone:size-10! phone:[&_svg]:size-4.5 not-phone:pointer-coarse:size-10!";

export function FavoriteStarButton({
  projectName,
  favorite,
  onToggle,
  className,
}: {
  projectName: string;
  favorite?: boolean | undefined;
  onToggle: () => void;
  className?: string;
}) {
  // Maia's icon buttons are round; Mira keeps its square ones.
  const round = useDesignStyle() === "maia";
  return (
    <button
      type="button"
      aria-label={favorite ? `Unpin ${projectName}` : `Pin ${projectName}`}
      aria-pressed={favorite}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onToggle();
      }}
      className={cn(
        "inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        favorite && "text-foreground",
        round && "rounded-full",
        className,
      )}
    >
      <ScopedIcon lucide={Pin} hugeicons={PinIcon} className={cn("size-3.5", favorite && "fill-current")} />
    </button>
  );
}
