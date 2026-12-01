import type { ReactNode } from "react";
import { cn } from "@/components/ui/cn";

export function ExploreStage({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      data-testid="explore-detail-stage"
      className={cn(
        "aspect-video min-h-64 w-full min-w-0 max-w-full overflow-hidden rounded-xl border border-border bg-muted",
        "lg:aspect-auto lg:min-h-[60dvh] lg:max-h-[72dvh]",
        className,
      )}
    >
      {children}
    </div>
  );
}
