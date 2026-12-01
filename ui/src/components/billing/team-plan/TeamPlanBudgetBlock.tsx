// Not in the open-source edition. Private source: same path.
// No team plans in this edition: no budget block, and the team name carries no plan badge.
import { cn } from "@/components/ui/cn";

export function TeamPlanBudgetBlock(_props: {
  budget: unknown;
  onSeePlan?: (() => void) | undefined;
  variant?: "menu" | "drawer";
}): null {
  return null;
}

export function TeamNameWithPlanBadge({ teamName, className }: { teamName: string; className?: string }) {
  return (
    <div className={cn("flex min-w-0 items-center gap-1.5", className)}>
      <span className="truncate text-xs text-muted-foreground">{teamName}</span>
    </div>
  );
}
