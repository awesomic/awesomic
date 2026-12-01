import { cva } from "class-variance-authority";
import { type ReactElement, type ReactNode, useState } from "react";
import type { PersonalConnectionMark } from "../../api/agent-session";
import { personalConnectionLabel } from "../../lib/personal-connection";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui";

/**
 * The green "close friends" ring around a logo or icon whose call used the
 * turn author's own connection in a chat other people can open.
 */
export const personalConnectionRingVariants = cva(
  "inline-flex shrink-0 ring-2 ring-success ring-offset-1 ring-offset-background",
  {
    variants: {
      size: {
        /** Around an `xs` logo or a 12–16 px icon. */
        xs: "rounded-md",
        /** Around an `sm` logo. */
        sm: "rounded-lg",
      },
    },
    defaultVariants: { size: "xs" },
  },
);

interface PersonalConnectionRingProps {
  mark: PersonalConnectionMark | null | undefined;
  /** The app the call used, for the tooltip. */
  appName?: string | null;
  size?: "xs" | "sm";
  className?: string;
  children: ReactNode;
}

/**
 * Rings `children` and explains the ring on hover, focus and tap — a phone has
 * no hover, so a tap toggles the tooltip. Renders `children` untouched when
 * the call used nothing personal. Never place it inside another button.
 */
export function PersonalConnectionRing({
  mark,
  appName,
  size = "xs",
  className,
  children,
}: PersonalConnectionRingProps): ReactElement {
  const [open, setOpen] = useState(false);
  if (!mark) return <>{children}</>;
  const label = personalConnectionLabel(mark, appName);
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger
        type="button"
        aria-label={label}
        data-personal-connection={mark.kind}
        className={cn(
          personalConnectionRingVariants({ size }),
          "cursor-help focus-visible:outline-none focus-visible:ring-ring",
          className,
        )}
        // The primitive closes on press; a tap must open it instead.
        onPointerDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setOpen((current) => !current);
        }}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="top" className="text-xs">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}
