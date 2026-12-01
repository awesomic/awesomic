import { cva } from "class-variance-authority";
import { ChevronUp, Plus } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { ArrowUp01Icon, PlusSignIcon } from "@/components/maia/hugeicons";
import { Button } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import { CURSOR_GLOW_CLASS, trackCursorGlow } from "@/lib/cursor-glow";
import { collapsedStarterCount, collapseStarters } from "@/lib/new-task-starter-collapse";
import type { NewTaskStarter } from "./new-task-suggestions";

/** `photo`: the glass pill over the /new photo (the chip variant's own look). `page`: a solid pill on a plain page. */
const chipSurface = cva("", {
  variants: {
    surface: {
      photo: "",
      // `!`: the chip variant's glass is declared outside the utility layer and would win otherwise.
      page: "border-border! bg-background! backdrop-blur-none! hover:bg-muted!",
    },
  },
  defaultVariants: { surface: "photo" },
});

/**
 * The compact starter badges above the /new composer. A pick fills the prompt; on phones the
 * badges sit in one row that scrolls sideways. A `collapsible` list (the Talent task types) shows
 * as many badges as the hero column fits (two rows on wider screens), then "+N more". Badge design
 * follows the task-creation prototype (`plan/task-creation-flow`). The picked badge reads as
 * pressed; picking it again clears it.
 */
export function NewTaskStarterChips({
  items,
  collapsible,
  selectedStarterId,
  onPick,
  surface = "photo",
}: {
  items: readonly NewTaskStarter[];
  collapsible: boolean;
  /** The starter whose prompt is in the composer; its badge reads as pressed. Omit it where a pick
   *  is a one-shot fill with no selection to show: the badges then are plain buttons, not toggles. */
  selectedStarterId?: string | null;
  onPick: (starter: NewTaskStarter) => void;
  surface?: "photo" | "page";
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [columnWidth, setColumnWidth] = useState(Number.POSITIVE_INFINITY);
  const [expanded, setExpanded] = useState(false);
  const hasItems = items.length > 0;

  // Measured before paint, and re-attached when the list first arrives (the row is not rendered while
  // it is empty), so a narrow column never flashes the wide count.
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!collapsible || !hasItems || !row) return;
    setColumnWidth(row.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setColumnWidth(entry.contentRect.width);
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, [collapsible, hasItems]);

  if (!hasItems) return null;
  const collapsedCount = collapsible ? collapsedStarterCount(columnWidth) : items.length;
  const { visible, hiddenCount } = collapseStarters(items, collapsedCount, expanded);
  // One toggle that stays mounted, so keyboard focus survives "+N more" ↔ "Show less".
  const canToggle = items.length > collapsedCount;
  return (
    <div
      ref={rowRef}
      className="mb-6 flex w-full flex-wrap items-center justify-center gap-2 animate-in fade-in-0 duration-200 phone:-mx-4 phone:mb-4 phone:w-auto phone:flex-nowrap phone:justify-start phone:self-stretch phone:overflow-x-auto phone:px-4 phone:[scrollbar-width:none] phone:[&>*]:shrink-0"
    >
      {visible.map((starter) => (
        <Button
          key={starter.id}
          type="button"
          variant="chip"
          size="sm"
          onClick={() => onPick(starter)}
          aria-pressed={selectedStarterId === undefined ? undefined : starter.id === selectedStarterId}
          onPointerMove={trackCursorGlow}
          className={cn(CURSOR_GLOW_CLASS, chipSurface({ surface }))}
        >
          {starter.hugeicon ? <ScopedIcon lucide={starter.Icon} hugeicons={starter.hugeicon} /> : <starter.Icon />}
          {starter.label}
        </Button>
      ))}
      {canToggle ? (
        <Button
          type="button"
          variant="chip-quiet"
          size="sm"
          aria-expanded={expanded}
          aria-label={expanded ? "Show fewer task types" : `Show ${hiddenCount} more task types`}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? (
            <ScopedIcon lucide={ChevronUp} hugeicons={ArrowUp01Icon} />
          ) : (
            <ScopedIcon lucide={Plus} hugeicons={PlusSignIcon} />
          )}
          {expanded ? "Show less" : `${hiddenCount} more`}
        </Button>
      ) : null}
    </div>
  );
}
