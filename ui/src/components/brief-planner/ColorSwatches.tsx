import type { ReactElement } from "react";
import { cn } from "@/components/ui";

/**
 * A row of colour dots: a brand's colours read from its site, or the palette
 * the planner proposed with "Pick for me" (#4879). The colours are the
 * client's or the proposal's own, not Studio tokens, so they are inline styles.
 */
export function ColorSwatches({
  colors,
  label,
  size = "md",
  className,
}: {
  colors: readonly string[];
  label: string;
  size?: "sm" | "md";
  className?: string;
}): ReactElement | null {
  if (colors.length === 0) return null;
  return (
    // Spans only (an image of the colours), so the row may sit inside a button or a paragraph.
    <span role="img" className={cn("flex flex-wrap items-center gap-1.5", className)} aria-label={label}>
      {colors.map((color) => (
        <span
          key={color}
          title={color}
          className={cn("block rounded-full border border-border", size === "sm" ? "size-3.5" : "size-5")}
          // An external colour (the client's site or the proposed palette), not a Studio token.
          style={{ backgroundColor: color }}
        />
      ))}
    </span>
  );
}
