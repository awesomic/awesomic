import { cva } from "class-variance-authority";
import type { ReactElement } from "react";
import { cn } from "../../lib/utils";

const dayDividerVariants = cva("", {
  variants: {
    // `pill`: the Agent chat's centred day pill. `line`: a people-chat feed rule with the day on it.
    variant: {
      pill: "text-center",
      line: "flex items-center gap-3 text-xs text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border",
    },
  },
  defaultVariants: { variant: "pill" },
});

/** The day label both chats draw where the local day changes. */
export function ChatDayDivider({
  label,
  variant = "pill",
  className,
}: {
  label: string;
  variant?: "pill" | "line";
  className?: string;
}): ReactElement {
  return (
    <div className={cn(dayDividerVariants({ variant }), className)}>
      {variant === "pill" ? (
        <span className="rounded-full bg-background px-3 py-1 text-xs text-muted-foreground phone:py-0.5">{label}</span>
      ) : (
        <span className="shrink-0">{label}</span>
      )}
    </div>
  );
}
