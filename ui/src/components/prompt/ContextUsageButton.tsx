import type { ReactElement } from "react";

import type { ContextWindowStats } from "../../lib/context-window-stats";
import { cn } from "../../lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "../ui";

export interface ContextUsageButtonProps {
  stats: ContextWindowStats | null;
  disabled?: boolean;
  className?: string;
}

function pillToneFor(tone: ContextWindowStats["tone"]): string {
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

export function ContextUsageButton({ stats, disabled, className }: ContextUsageButtonProps): ReactElement | null {
  if (!stats) return null;
  const percent = stats.usedPercent;
  const ariaLabel = `Open context window usage: ${stats.percentLabel}`;

  return (
    <Popover>
      <PopoverTrigger
        aria-label={ariaLabel}
        disabled={disabled}
        className={cn(
          "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-input bg-input/20 transition-colors hover:bg-input/40 hover:text-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 disabled:pointer-events-none disabled:opacity-50 dark:bg-input/30 dark:hover:bg-input/50",
          pillToneFor(stats.tone),
          className,
        )}
      >
        <ProgressRing percent={percent} />
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="flex w-80 flex-col gap-3! p-3!">
        <div>
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-foreground">Context</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">
              {stats.usedLabel} / {stats.maxLabel} · {stats.percentLabel}
            </span>
          </div>
          <div
            className="mt-2 h-1 w-full overflow-hidden rounded-full bg-secondary"
            role="img"
            aria-label="Context window usage"
          >
            <div className="h-full bg-chart-3 transition-all" style={{ width: `${Math.min(100, percent)}%` }} />
          </div>
        </div>

        {stats.segments.length > 0 && (
          <>
            <div className="-mx-3 h-px bg-border" />
            <dl className="flex flex-col gap-3">
              {stats.segments.map((segment) => {
                const fillPercent = Math.min(100, segment.percentOfWindow);
                return (
                  <div key={segment.id}>
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <dt className="font-medium text-foreground">{segment.label}</dt>
                      <dd className="tabular-nums text-muted-foreground">
                        {segment.tokenLabel} · {segment.percentLabel}
                      </dd>
                    </div>
                    <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-secondary">
                      <div className="h-full bg-chart-3 transition-all" style={{ width: `${fillPercent}%` }} />
                    </div>
                  </div>
                );
              })}
            </dl>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
