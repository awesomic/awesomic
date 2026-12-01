import { CheckIcon, LoaderCircle } from "lucide-react";
import type { ComponentProps } from "react";
import { Badge } from "@/components/ui";
import { cn } from "@/components/ui/cn";

/** The chat's run state in its header, on a phone and on desktop (where it also triggers the run-stats tooltip). */
export function AgentSessionStatusBadge({
  busy,
  label,
  iconOnly = false,
  className,
  ...props
}: {
  busy: boolean;
  label: string;
  /**
   * Draws the state as a glyph and keeps the label for assistive tech. Only for a
   * state a glyph can carry on its own: working (the spinner) or finished (a check).
   */
  iconOnly?: boolean;
} & Omit<ComponentProps<typeof Badge>, "children">) {
  return (
    <Badge
      data-testid="agent-session-status"
      variant={busy ? "secondary" : "outline"}
      className={cn("shrink-0 cursor-default", iconOnly && "size-6 justify-center px-0 [&>svg]:size-3.5!", className)}
      {...props}
    >
      {busy && <LoaderCircle className="size-4 animate-spin" aria-hidden />}
      {iconOnly && !busy && <CheckIcon aria-hidden />}
      {iconOnly ? <span className="sr-only">{label}</span> : label}
    </Badge>
  );
}
