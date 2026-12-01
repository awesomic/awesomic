import { ChevronLeft, ChevronRight } from "lucide-react";
import type { ReactElement } from "react";
import {
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import type { PreviewNavigation } from "@/lib/preview-navigation";

interface PreviewPageSwitcherProps {
  navigation: PreviewNavigation;
  onSelect: (path: string) => void;
}

/**
 * Unified page/slide switcher: `‹ [Select] ›`. One control for multi-page sites
 * (`kind: "page"`) and slide decks (`kind: "slide"`). Replaces the legacy
 * PreviewSelector pills and the bottom PreviewSlideNavigation overlay; shared by
 * the split top bar and the fullscreen header.
 */
export function PreviewPageSwitcher({ navigation, onSelect }: PreviewPageSwitcherProps): ReactElement {
  const { kind, entries, currentPath, currentLabel, currentIndex, total, previousPath, nextPath } = navigation;
  const isSlide = kind === "slide";
  // Slides: bare numbering (`1 / 10`) — keeps the control compact. Pages keep
  // their descriptive labels.
  const triggerText = isSlide ? `${currentIndex + 1} / ${total}` : currentLabel;
  const prevLabel = isSlide ? "Previous slide" : "Previous page";
  const nextLabel = isSlide ? "Next slide" : "Next page";

  // When the split toolbar is too narrow for a 2-row layout, drop the arrows and
  // keep only the dropdown — selection still works, and it buys back the width
  // needed to avoid a third row.
  const compactHide = "@max-[520px]/toolbar:hidden";

  return (
    <div className="flex items-center gap-0.5">
      <ArrowButton
        className={compactHide}
        label={prevLabel}
        disabled={!previousPath}
        onClick={() => previousPath && onSelect(previousPath)}
      >
        <ChevronLeft className="size-3.5" />
      </ArrowButton>
      <Select value={currentPath} onValueChange={(value) => value && onSelect(value)}>
        <SelectTrigger aria-label={kind === "slide" ? "Select slide" : "Select page"} className="h-7">
          <span className="max-w-44 truncate">{triggerText}</span>
        </SelectTrigger>
        <SelectContent position="popper" sideOffset={4} align="center" className="max-h-72">
          {entries.map((entry, idx) => (
            <SelectItem key={entry.path} value={entry.path}>
              {isSlide ? String(idx + 1) : entry.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <ArrowButton
        className={compactHide}
        label={nextLabel}
        disabled={!nextPath}
        onClick={() => nextPath && onSelect(nextPath)}
      >
        <ChevronRight className="size-3.5" />
      </ArrowButton>
    </div>
  );
}

function ArrowButton({
  label,
  disabled,
  onClick,
  children,
  className,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: ReactElement;
  className?: string;
}): ReactElement {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          className={cn(
            "size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
            className,
          )}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
