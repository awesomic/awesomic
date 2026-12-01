// Not in the open-source edition. Private source: same path.
// Only a plan ever disabled these controls, and nothing is sold in this edition: the control renders alone.
import type { ReactNode } from "react";

export function DisabledReasonTooltip({
  children,
}: {
  reason: string | undefined;
  children: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  asChild?: boolean;
  className?: string;
}) {
  return <>{children}</>;
}
