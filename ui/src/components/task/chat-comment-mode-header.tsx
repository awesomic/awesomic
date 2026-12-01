import { X } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { Button, ToggleGroup, ToggleGroupItem, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";

type CommentFilter = "open" | "resolved";

/** The chat column's header in comment mode — mirrors the preview panel's title bar. */
export function ChatCommentModeHeader({
  filter,
  onFilterChange,
  actions,
  onClose,
}: {
  filter: CommentFilter;
  onFilterChange: (filter: CommentFilter) => void;
  actions: ReactNode;
  onClose: () => void;
}): ReactElement {
  return (
    <header className="flex min-h-14 shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-2">
      {/* The filter tab doubles as the header title — no separate label. */}
      <ToggleGroup
        type="single"
        value={filter}
        onValueChange={(next) => next && onFilterChange(next as CommentFilter)}
        variant="outline"
        spacing={0}
        aria-label="Comment filter"
      >
        <ToggleGroupItem
          value="open"
          className="h-7 px-2.5 font-normal! text-muted-foreground aria-checked:bg-muted! aria-checked:text-foreground!"
        >
          Open comments
        </ToggleGroupItem>
        <ToggleGroupItem
          value="resolved"
          className="h-7 border-l-0! px-2.5 font-normal! text-muted-foreground aria-checked:bg-muted! aria-checked:text-foreground!"
        >
          Resolved
        </ToggleGroupItem>
      </ToggleGroup>
      <div className="flex shrink-0 items-center gap-1">
        {actions}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close comments"
              onClick={onClose}
              className="size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            >
              <X className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Close comments</TooltipContent>
        </Tooltip>
      </div>
    </header>
  );
}
