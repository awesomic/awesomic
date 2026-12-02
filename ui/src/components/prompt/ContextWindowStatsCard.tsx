import { cva } from "class-variance-authority";
import { type ReactElement, useEffect, useRef } from "react";
import type { SessionSkill } from "@/api/agent-session";
import { cn } from "@/components/ui/cn";
import { formatSpendUsd } from "@/lib/billing/spend-format";
import type { ContextWindowStats } from "@/lib/context-window-stats";
import { ContextCompactionReceipt } from "./ContextCompactionReceipt";

interface ContextWindowStatsCardProps {
  stats: ContextWindowStats;
  loadedSkills?: readonly SessionSkill[];
  sessionSpendUsd?: number | null;
  monthlyUsageUsd?: number | null;
  monthlyUsageLoading?: boolean;
  /** When provided, shows a manual "Compact context" action. Omitted while a turn is running. */
  onCompact?: () => void;
  compacting?: boolean;
  /**
   * Where the compaction status sits. `pinned` keeps it on screen at the foot of a scrolling popover or
   * sheet; `inline` puts it right after the last section, for a fixed-height phone card where a pinned
   * block would cover the list above it.
   */
  compactionPlacement?: "pinned" | "inline";
}

const VISIBLE_LOADED_SKILLS = 4;

const compactionSectionVariants = cva("flex flex-col gap-2", {
  variants: {
    placement: {
      pinned: "sticky bottom-0 -mx-3 -mb-3 bg-popover px-3 pt-1 pb-3",
      inline: "",
    },
  },
});

export function ContextWindowStatsCard({
  stats,
  loadedSkills = [],
  sessionSpendUsd,
  monthlyUsageUsd,
  monthlyUsageLoading,
  onCompact,
  compacting,
  compactionPlacement = "pinned",
}: ContextWindowStatsCardProps): ReactElement {
  const compactionActionRef = useRef<HTMLButtonElement | null>(null);
  const compaction = stats.compaction;

  useEffect(() => {
    if (compaction?.state.kind === "failure" && !compaction.state.actionDisabled) {
      compactionActionRef.current?.focus();
    }
  }, [compaction?.state.actionDisabled, compaction?.state.kind]);

  return (
    <>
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
          <div className="h-full bg-chart-3 transition-all" style={{ width: `${Math.min(100, stats.usedPercent)}%` }} />
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Estimated transcript, excluding raw media payloads.</p>
      </div>

      {stats.segments.length > 0 && (
        <>
          <div className="-mx-3 h-px bg-border" />
          <dl className="flex flex-col gap-3">
            {stats.segments.map((segment) => (
              <div key={segment.id}>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <dt className="font-medium text-foreground">{segment.label}</dt>
                  <dd className="tabular-nums text-muted-foreground">
                    {segment.tokenLabel} · {segment.percentLabel}
                  </dd>
                </div>
                <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-secondary">
                  <div
                    className="h-full bg-chart-3 transition-all"
                    style={{ width: `${Math.min(100, segment.percentOfWindow)}%` }}
                  />
                </div>
              </div>
            ))}
          </dl>
        </>
      )}

      {loadedSkills.length > 0 && (
        <>
          <div className="-mx-3 h-px bg-border" />
          <div className="min-w-0 text-xs">
            <span className="font-medium text-foreground">Skills loaded</span>
            <ul className="mt-2 flex min-w-0 max-w-full flex-wrap gap-1.5" aria-label="Skills loaded">
              {loadedSkills.slice(0, VISIBLE_LOADED_SKILLS).map((skill) => (
                <li
                  key={skill.id}
                  title={skill.name}
                  className="max-w-full min-w-0 truncate rounded-full bg-muted px-2 py-0.5 text-muted-foreground"
                >
                  {skill.name}
                </li>
              ))}
            </ul>
            {loadedSkills.length > VISIBLE_LOADED_SKILLS && (
              <details className="mt-1.5 min-w-0 max-w-full">
                <summary className="w-fit cursor-pointer list-none rounded-full bg-muted px-2 py-0.5 text-muted-foreground hover:text-foreground">
                  +{loadedSkills.length - VISIBLE_LOADED_SKILLS} more
                </summary>
                <ul className="mt-1.5 flex min-w-0 max-w-full flex-wrap gap-1.5" aria-label="More skills loaded">
                  {loadedSkills.slice(VISIBLE_LOADED_SKILLS).map((skill) => (
                    <li
                      key={skill.id}
                      title={skill.name}
                      className="max-w-full min-w-0 truncate rounded-full bg-muted px-2 py-0.5 text-muted-foreground"
                    >
                      {skill.name}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        </>
      )}

      {stats.latestUsage && (
        <>
          <div className="-mx-3 h-px bg-border" />
          <div className="text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">Last turn input</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {stats.latestUsage.inputLabel} · {stats.latestUsage.inputPercentLabel}
              </span>
            </div>
            <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-secondary">
              <div
                className="h-full bg-chart-3 transition-all"
                style={{ width: `${Math.min(100, stats.latestUsage.inputPercentOfWindow)}%` }}
              />
            </div>
            <p className="mt-2 text-muted-foreground">
              of {stats.latestUsage.maxLabel} window
              {stats.latestUsage.cacheReadInputLabel ? ` · cached read ${stats.latestUsage.cacheReadInputLabel}` : ""}
            </p>
          </div>
        </>
      )}

      {sessionSpendUsd !== undefined && sessionSpendUsd !== null && sessionSpendUsd > 0 && (
        <>
          <div className="-mx-3 h-px bg-border" />
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-foreground">This chat</span>
            <span className="shrink-0 tabular-nums text-muted-foreground" aria-live="polite" aria-atomic="true">
              {/* Sub-cent spend (a few app calls) reads "<$0.01", never "$0.00". */}
              {formatSpendUsd(sessionSpendUsd)}
            </span>
          </div>
        </>
      )}

      {monthlyUsageUsd !== undefined && (
        <>
          <div className="-mx-3 h-px bg-border" />
          <div className="text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">Monthly usage</span>
              <span className="shrink-0 tabular-nums text-muted-foreground" aria-live="polite" aria-atomic="true">
                {monthlyUsageLoading
                  ? "Loading…"
                  : monthlyUsageUsd === null
                    ? "Unavailable"
                    : `${formatSpendUsd(Math.max(0, monthlyUsageUsd))} total`}
              </span>
            </div>
            <p className="mt-2 text-muted-foreground">Your total cost this month.</p>
          </div>
        </>
      )}

      {(stats.pricingThreshold || (stats.omittedToolResultCount > 0 && stats.omittedToolResultLabel)) && (
        <>
          <div className="-mx-3 h-px bg-border" />
          <div className="flex flex-col gap-2 text-xs">
            {stats.pricingThreshold && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">{stats.pricingThreshold.label}</span>
                <span
                  className={cn(
                    "inline-flex shrink-0 items-center rounded-full px-2 py-0.5 font-medium",
                    stats.pricingThreshold.active ? "bg-warning/15 text-warning" : "bg-muted text-muted-foreground",
                  )}
                >
                  {stats.pricingThreshold.active ? `Active · over ${stats.pricingThreshold.tokenLabel}` : "Inactive"}
                </span>
              </div>
            )}
            {stats.omittedToolResultCount > 0 && stats.omittedToolResultLabel && (
              <p className="text-muted-foreground">
                {stats.omittedToolResultCount} media {stats.omittedToolResultCount === 1 ? "file" : "files"} excluded
                from the estimate (~{stats.omittedToolResultLabel} tokens)
              </p>
            )}
          </div>
        </>
      )}

      {compaction ? (
        <>
          <div className="-mx-3 h-px bg-border" />
          <section
            aria-label="Context compaction status"
            className={compactionSectionVariants({ placement: compactionPlacement })}
          >
            <p className="text-xs text-muted-foreground">{compaction.state.description}</p>
            <p aria-live="polite" aria-atomic="true" className="sr-only">
              {compaction.state.announcement}
            </p>
            <button
              ref={compactionActionRef}
              type="button"
              data-context-compaction-action="true"
              onClick={onCompact}
              disabled={compaction.state.actionDisabled || !onCompact}
              className="inline-flex h-7 items-center justify-center rounded-md border border-input bg-input/20 px-2 text-xs font-medium text-foreground transition-colors hover:bg-input/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {compaction.state.actionLabel}
            </button>
            {compaction.latestReceipt ? <ContextCompactionReceipt receipt={compaction.latestReceipt} compact /> : null}
          </section>
        </>
      ) : onCompact ? (
        <>
          <div className="-mx-3 h-px bg-border" />
          <div className="flex flex-col gap-2">
            <button
              type="button"
              onClick={onCompact}
              disabled={compacting}
              className="inline-flex h-7 items-center justify-center rounded-md border border-input bg-input/20 px-2 text-xs font-medium text-foreground transition-colors hover:bg-input/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 disabled:opacity-50"
            >
              {compacting ? "Compacting…" : "Compact context"}
            </button>
            <p className="text-xs text-muted-foreground">
              Summarizes the conversation and resets the model context to cut re-read cost.
            </p>
          </div>
        </>
      ) : null}
    </>
  );
}
