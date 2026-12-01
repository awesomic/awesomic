import { type ReactElement, useEffect, useState } from "react";
import { Progress } from "@/components/ui";
import type {
  ProviderRateLimitWindow,
  ProviderRemainingUsageResponse,
  ProviderSubscriptionAccountUsage,
  ProviderSubscriptionUsageMetrics,
} from "../../api/provider-subscriptions";
import { getProviderRemainingUsage } from "../../api/provider-subscriptions";
import { HOSTING_COPY } from "../../lib/credits-name";
import { cn } from "../../lib/utils";

const WINDOWS = ["24h", "7d", "30d"] as const;
const compactNumber = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

function tokenTotal(metrics: ProviderSubscriptionUsageMetrics): string {
  return compactNumber.format(metrics.inputTokens + metrics.outputTokens);
}

function turnLabel(turns: number): string {
  return `${compactNumber.format(turns)} ${turns === 1 ? "turn" : "turns"}`;
}

const MINUTES_PER_DAY = 1_440;
const MINUTES_PER_WEEK = 10_080;
const resetDate = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });

/** A provider window's length in words: 300 minutes is "5-hour", a week is "Weekly". */
export function usageWindowLabel(minutes: number): string {
  if (minutes === MINUTES_PER_WEEK) return "Weekly";
  if (minutes % MINUTES_PER_DAY === 0) return `${minutes / MINUTES_PER_DAY}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}

/** A reset within a day reads as a countdown; a later one names its date, so a week-away reset is not read as today. */
function resetLabel(resetsAt: number, nowMs: number): string {
  const remainingMinutes = Math.ceil((resetsAt * 1_000 - nowMs) / 60_000);
  if (remainingMinutes >= MINUTES_PER_DAY) return `resets ${resetDate.format(new Date(resetsAt * 1_000))}`;
  const hours = Math.floor(remainingMinutes / 60);
  const minutes = remainingMinutes % 60;
  if (hours === 0) return `resets in ${minutes}m`;
  return `resets in ${hours}h${minutes === 0 ? "" : ` ${minutes}m`}`;
}

function updatedLabel(observedAt: string, nowMs: number): string {
  const minutes = Math.floor((nowMs - Date.parse(observedAt)) / 60_000);
  if (minutes < 1) return "Updated just now";
  if (minutes < 60) return `Updated ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Updated ${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `Updated ${days} ${days === 1 ? "day" : "days"} ago`;
}

function UsageWindow({ window, nowMs }: { window: ProviderRateLimitWindow; nowMs: number }): ReactElement {
  const label = usageWindowLabel(window.windowDurationMins);
  // A reported window whose reset has passed says nothing about usage since.
  if (window.resetsAt * 1_000 <= nowMs) {
    return <p className="text-xs text-muted-foreground">{label} · reset since this update</p>;
  }
  return (
    <div className="space-y-1">
      <p className="text-xs tabular-nums text-muted-foreground">
        {label} · {window.usedPercent}% used · {resetLabel(window.resetsAt, nowMs)}
      </p>
      <Progress value={window.usedPercent} aria-label={`${label} usage`} className="bg-foreground/10" />
    </div>
  );
}

export function ProviderRemainingUsageLine({
  remaining,
  unavailable = false,
  nowMs = Date.now(),
  className,
}: {
  remaining: ProviderRemainingUsageResponse | null;
  unavailable?: boolean;
  nowMs?: number;
  className?: string;
}): ReactElement | null {
  if (unavailable || remaining?.availability === "unavailable") {
    return <p className={cn("text-xs text-muted-foreground", className)}>Usage left not available</p>;
  }
  if (remaining?.availability === "not_observed") {
    return (
      <p className={cn("text-xs text-muted-foreground", className)}>
        No usage reported yet. It updates when this account runs a turn.
      </p>
    );
  }
  if (remaining?.availability !== "available") return null;
  const { primary, secondary } = remaining;
  if (!primary && !secondary) return null;
  return (
    <div className={cn("space-y-2", className)}>
      {primary ? <UsageWindow window={primary} nowMs={nowMs} /> : null}
      {secondary ? <UsageWindow window={secondary} nowMs={nowMs} /> : null}
      {remaining.observedAt ? (
        <p className="text-xs text-muted-foreground">
          <time dateTime={remaining.observedAt}>{updatedLabel(remaining.observedAt, nowMs)}</time>
        </p>
      ) : null}
    </div>
  );
}

export function ProviderAccountUsage({
  accountId,
  connectionKind,
  usage,
  unavailable = false,
}: {
  accountId: string;
  connectionKind: "subscription" | "custom_proxy";
  usage: ProviderSubscriptionAccountUsage | null;
  unavailable?: boolean;
}): ReactElement | null {
  const [remaining, setRemaining] = useState<ProviderRemainingUsageResponse | null>(null);
  const [remainingUnavailable, setRemainingUnavailable] = useState(false);
  const [remainingResolved, setRemainingResolved] = useState(false);
  useEffect(() => {
    let active = true;
    setRemaining(null);
    setRemainingUnavailable(false);
    setRemainingResolved(false);
    if (connectionKind === "custom_proxy") {
      setRemainingResolved(true);
      return;
    }
    void getProviderRemainingUsage(accountId)
      .then((response) => {
        if (!active) return;
        if (response.accountId !== accountId) {
          setRemainingUnavailable(true);
          return;
        }
        setRemaining(response);
      })
      .catch(() => {
        if (active) setRemainingUnavailable(true);
      })
      .finally(() => {
        if (active) setRemainingResolved(true);
      });
    return () => {
      active = false;
    };
  }, [accountId, connectionKind]);

  if (unavailable) {
    return (
      <section className="mt-3 rounded-md bg-muted p-3" aria-label="Personal account usage">
        <ProviderRemainingUsageLine remaining={remaining} unavailable={remainingUnavailable} />
        <p role="status" className="mt-2.5 text-xs text-muted-foreground">
          Personal-account usage is unavailable right now
        </p>
      </section>
    );
  }
  if (!usage) {
    // A custom proxy has no remaining-quota line, so there is nothing to show yet.
    if (!remainingResolved || connectionKind === "custom_proxy") return null;
    return (
      <section className="mt-3 rounded-md bg-muted p-3" aria-label="Personal account usage">
        <ProviderRemainingUsageLine remaining={remaining} unavailable={remainingUnavailable} />
      </section>
    );
  }

  const headline = usage.windows["30d"];

  return (
    <section className="mt-3 rounded-lg bg-muted/50 px-3 py-2.5" aria-label="Personal account usage">
      <ProviderRemainingUsageLine remaining={remaining} unavailable={remainingUnavailable} className="mb-3" />
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="text-xs text-muted-foreground">{HOSTING_COPY.savedEstimateLabel}</span>
        <span className="text-sm font-semibold tabular-nums text-foreground">
          {dollars.format(headline.studioCreditsSavedUsd)}
        </span>
      </div>
      <dl className="mt-2 grid grid-cols-3 gap-2">
        {WINDOWS.map((window) => {
          const metrics = usage.windows[window];
          return (
            <div key={window} className="min-w-0 border-l border-border/60 pl-2 first:border-l-0 first:pl-0">
              <dt className="text-xs font-medium text-muted-foreground">{window}</dt>
              <dd className="mt-0.5 text-xs font-medium tabular-nums text-foreground">{turnLabel(metrics.turns)}</dd>
              <dd className="text-xs tabular-nums text-muted-foreground">{tokenTotal(metrics)} tokens</dd>
            </div>
          );
        })}
      </dl>
      <p
        className="mt-2 truncate text-xs text-muted-foreground"
        title={headline.models.length > 0 ? headline.models.join(", ") : "No models used"}
      >
        {headline.models.length > 0 ? headline.models.join(", ") : "No models used"}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        {headline.lastUsedAt ? (
          <>
            Last used{" "}
            <time dateTime={headline.lastUsedAt}>{new Date(headline.lastUsedAt).toLocaleDateString("en-US")}</time>
          </>
        ) : (
          "No recent use"
        )}
      </p>
    </section>
  );
}
