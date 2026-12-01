import type { CommentStatus } from "@/api/types";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";

const STATUS_STYLES: Record<CommentStatus, string> = {
  open: "bg-foreground border-foreground text-white",
  in_progress: "bg-warning border-warning text-app-bg",
  resolved: "bg-card border-foreground/20 text-muted-foreground opacity-60",
};

interface CommentPinProps {
  index: number;
  /** CSS `left` — percent for fixed artboards, px for scroll-tracked previews. */
  left: string;
  /** CSS `top` — percent for fixed artboards, px for scroll-tracked previews. */
  top: string;
  status: CommentStatus;
  isSelected: boolean;
  onClick: () => void;
}

export function CommentPin({ index, left, top, status, isSelected, onClick }: CommentPinProps) {
  const colors = STATUS_STYLES[status];

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          aria-label={`Comment #${index + 1} (${status})`}
          title={`Comment #${index + 1} (${status})`}
          onClick={(e) => {
            e.stopPropagation();
            onClick();
          }}
          className={`absolute -translate-x-1/2 -translate-y-1/2 w-6 h-6 rounded-full border-2 text-[10px] font-bold flex items-center justify-center cursor-pointer pointer-events-auto transition-[transform,opacity,background-color,border-color,color] duration-150 hover:scale-125 hover:opacity-100 ${colors} ${
            isSelected ? "ring-2 ring-ring/50 scale-125 z-10 opacity-100" : "z-[5]"
          }`}
          style={{ left, top }}
        >
          {index + 1}
        </button>
      </TooltipTrigger>
      <TooltipContent>
        Comment #{index + 1} ({status})
      </TooltipContent>
    </Tooltip>
  );
}
