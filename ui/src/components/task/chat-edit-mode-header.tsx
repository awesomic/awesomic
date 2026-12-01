import { Pencil, Redo2, Undo2, X } from "lucide-react";
import type { ReactElement } from "react";
import { Button, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";

interface ChatEditModeHeaderProps {
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onClose: () => void;
}

/** The chat column's header while the visual editor is open; mirrors the comment header's title bar. */
export function ChatEditModeHeader({
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onClose,
}: ChatEditModeHeaderProps): ReactElement {
  return (
    <header className="flex min-h-14 shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-2">
      <div className="flex items-center gap-2">
        <Pencil className="size-4 text-muted-foreground" />
        <span className="font-medium text-sm">Edit</span>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Undo"
              disabled={!canUndo}
              onClick={onUndo}
              className="size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            >
              <Undo2 className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Undo</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Redo"
              disabled={!canRedo}
              onClick={onRedo}
              className="size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            >
              <Redo2 className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Redo</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close editor"
              onClick={onClose}
              className="size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            >
              <X className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Close editor</TooltipContent>
        </Tooltip>
      </div>
    </header>
  );
}
