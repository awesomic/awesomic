import { cn } from "@/components/ui/cn";

/**
 * Compact chip rendering a file's purpose label (e.g. "brand", "moodboard",
 * "reference"). Visual only — wire `onClick` to open the inspector's
 * purpose editor.
 */

export interface PurposeTagChipProps {
  purpose: string | null;
  onClick?: () => void;
  className?: string;
}

export function PurposeTagChip({ purpose, onClick, className }: PurposeTagChipProps) {
  const label = purpose?.trim();
  // Empty + not clickable = no affordance to render. Was "untagged" which
  // read as an error state to users (design-review-2 finding: removes
  // meaningless noise next to link rows).
  if (!label && !onClick) return null;
  const displayLabel = label ?? "+ tag";
  const empty = !label;
  const Comp = onClick ? "button" : "span";
  return (
    <Comp
      {...(onClick ? { type: "button" as const, onClick } : {})}
      className={cn(
        "inline-flex items-center rounded-sm px-1.5 py-0.5 font-mono text-[11px] tabular-nums",
        empty ? "border border-dashed border-border text-muted-foreground/60" : "bg-card text-muted-foreground",
        onClick && "hover:bg-muted/50 hover:text-foreground transition-colors",
        className,
      )}
    >
      {displayLabel}
    </Comp>
  );
}
