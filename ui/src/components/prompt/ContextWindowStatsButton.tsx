import { type ReactElement, useRef, useState } from "react";
import type { SessionSkill } from "../../api/agent-session";
import { fetchTeamUsage } from "../../api/usage";
import type { ContextWindowStats } from "../../lib/context-window-stats";
import { Popover, PopoverContent, PopoverTrigger } from "../ui";
import { cn } from "../ui/cn";
import { ContextWindowStatsCard } from "./ContextWindowStatsCard";

interface ContextWindowStatsButtonProps {
  stats: ContextWindowStats;
  loadedSkills?: readonly SessionSkill[];
  sessionSpendUsd?: number | null;
  onCompact?: () => void;
  compacting?: boolean;
}

const MONTHLY_USAGE_REFRESH_INTERVAL_MS = 30_000;

function ringToneClass(tone: ContextWindowStats["tone"]): string {
  if (tone === "danger") return "text-destructive";
  if (tone === "warning") return "text-warning";
  return "text-muted-foreground";
}

function ProgressRing({ percent }: { percent: number }): ReactElement {
  const radius = 6;
  const circumference = 2 * Math.PI * radius;
  const fillRatio = Math.max(0, Math.min(100, percent)) / 100;
  const dash = circumference * fillRatio;
  return (
    <svg viewBox="0 0 16 16" className="size-3.5" aria-hidden="true">
      <circle cx="8" cy="8" r={radius} fill="none" stroke="var(--border)" strokeWidth="2.25" />
      <circle
        cx="8"
        cy="8"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.25"
        strokeLinecap="round"
        strokeDasharray={`${dash} ${circumference - dash}`}
        transform="rotate(-90 8 8)"
      />
    </svg>
  );
}

export function ContextWindowStatsButton({
  stats,
  loadedSkills = [],
  sessionSpendUsd,
  onCompact,
  compacting,
}: ContextWindowStatsButtonProps): ReactElement {
  const [monthlyUsageUsd, setMonthlyUsageUsd] = useState<number | null>(null);
  const [monthlyUsageLoading, setMonthlyUsageLoading] = useState(false);
  const monthlyUsageFetchedAtRef = useRef(0);

  async function refreshMonthlyUsage(): Promise<void> {
    setMonthlyUsageLoading(true);
    try {
      const usage = await fetchTeamUsage();
      if (usage.team) {
        setMonthlyUsageUsd(usage.me?.spendUsd ?? 0);
        monthlyUsageFetchedAtRef.current = Date.now();
      } else {
        setMonthlyUsageUsd(null);
        monthlyUsageFetchedAtRef.current = Date.now();
      }
    } catch {
      setMonthlyUsageUsd(null);
      monthlyUsageFetchedAtRef.current = 0;
    } finally {
      setMonthlyUsageLoading(false);
    }
  }

  return (
    <Popover
      onOpenChange={(open) => {
        const cacheIsFresh = Date.now() - monthlyUsageFetchedAtRef.current < MONTHLY_USAGE_REFRESH_INTERVAL_MS;
        if (open && !monthlyUsageLoading && !cacheIsFresh) void refreshMonthlyUsage();
      }}
    >
      <PopoverTrigger
        data-composer-context=""
        aria-label={`Open context window usage: ${stats.percentLabel}`}
        className={cn(
          "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-input bg-input/20 transition-colors hover:bg-input/40 hover:text-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 dark:bg-input/30 dark:hover:bg-input/50",
          ringToneClass(stats.tone),
        )}
      >
        <ProgressRing percent={stats.usedPercent} />
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="flex w-80 flex-col gap-3! p-3!">
        <ContextWindowStatsCard
          stats={stats}
          loadedSkills={loadedSkills}
          monthlyUsageUsd={monthlyUsageUsd}
          monthlyUsageLoading={monthlyUsageLoading}
          {...(sessionSpendUsd !== undefined ? { sessionSpendUsd } : {})}
          {...(onCompact ? { onCompact } : {})}
          {...(compacting ? { compacting } : {})}
        />
      </PopoverContent>
    </Popover>
  );
}
