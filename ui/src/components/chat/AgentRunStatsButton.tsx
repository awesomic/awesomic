import type { ReactElement } from "react";
import { useEffect, useState } from "react";
import type { AgentModelId, AgentProvider, AgentReasoningEffort } from "@/api/agent-session";
import { PROVIDER_AUTH_SOURCES } from "@/api/provider-auth-contract";
import { getProviderSubscriptionProvenance } from "@/api/provider-subscriptions";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui";
import { type AgentRunStats, formatModelName, formatRunTokenCount } from "@/lib/agent-run-stats";
import { providerAuthProvenanceCopy } from "@/lib/provider-auth-provenance";

interface AgentRunStatsButtonProps {
  stats: AgentRunStats;
  provider: AgentProvider;
  model: AgentModelId;
  reasoningEffort: AgentReasoningEffort;
}

export function AgentRunStatsButton({
  stats,
  provider,
  model,
  reasoningEffort,
}: AgentRunStatsButtonProps): ReactElement | null {
  const [open, setOpen] = useState(false);
  const ownAccountLabel = useOwnFundingAccountLabel(stats, open);
  if (!stats.isTerminal || stats.toolCount + stats.messageCount + stats.fileCount === 0) return null;

  const displayProvider = stats.effectiveProvider ?? provider;
  const displayModel = stats.usage?.model ?? stats.effectiveModel ?? model;
  const hasTokenUsage = Boolean(stats.usage);
  const fundingCopy =
    ownAccountLabel === undefined
      ? null
      : providerAuthProvenanceCopy(stats.authSource ?? undefined, stats.authProvider ?? undefined, ownAccountLabel);
  const summaryParts = [
    stats.totalLabel ?? "completed",
    `${stats.toolCount} ${stats.toolCount === 1 ? "tool" : "tools"}`,
    `${stats.messageCount} ${stats.messageCount === 1 ? "message" : "messages"}`,
  ];

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Open run stats"
          className="inline-flex h-7 w-fit max-w-full items-center gap-2 rounded-md px-1.5 text-studio-chat-ui font-medium tabular-nums text-muted-foreground hover:bg-surface hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="truncate">{summaryParts.join(" · ")}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="w-80 max-w-sm p-3 sm:w-96">
        <div className="space-y-3 text-xs">
          <div>
            <div className="font-medium text-foreground">{formatModelName(displayModel, displayProvider)}</div>
            <div className="mt-1 text-muted-foreground">
              {stats.startedAtLabel ? `Started ${stats.startedAtLabel}` : "Start time unavailable"}
              {stats.totalLabel ? ` · ${stats.totalLabel}` : ""}
            </div>
          </div>

          <div className="-mx-3 h-px bg-border" />
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2">
            <StatRow label="Status" value={stats.status} />
            <StatRow label="Reasoning" value={reasoningEffort} />
            {fundingCopy ? <StatRow label="Model funding" value={fundingCopy.label} /> : null}
            <StatRow label="Tools" value={String(stats.toolCount)} />
            <StatRow label="Messages" value={String(stats.messageCount)} />
            <StatRow label="Files" value={String(stats.fileCount)} />
            <StatRow label="Thinking" value={String(stats.thinkingCount)} />
          </dl>
          {fundingCopy ? <p className="text-muted-foreground">{fundingCopy.tooltip}</p> : null}

          <div className="-mx-3 h-px bg-border" />
          {hasTokenUsage ? (
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2">
              <StatRow label="Input" value={formatRunTokenCount(stats.usage?.inputTokens)} />
              <StatRow label="Output" value={formatRunTokenCount(stats.usage?.outputTokens)} />
              <StatRow label="Cache read" value={formatRunTokenCount(stats.usage?.cacheReadInputTokens)} />
              <StatRow label="Cache write" value={formatRunTokenCount(stats.usage?.cacheCreationInputTokens)} />
              <StatRow label="Reasoning tokens" value={formatRunTokenCount(stats.usage?.reasoningTokens)} />
              <StatRow label="Cost" value={formatRunCost(stats.usage?.costUsd)} />
            </dl>
          ) : (
            <div className="text-muted-foreground">Token usage was not reported.</div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The label of the sender's own connection that ran the turn. The provenance
 * route answers only the person who sent it, so a collaborator gets a 404 and
 * keeps the identity-free copy. Looked up when the popover opens; `undefined`
 * while that lookup is in flight, `null` when there is no label to show.
 */
function useOwnFundingAccountLabel(stats: AgentRunStats, open: boolean): string | null | undefined {
  const [label, setLabel] = useState<{ messageId: string; value: string | null } | null>(null);
  const personal =
    stats.authSource === PROVIDER_AUTH_SOURCES.userSubscription ||
    stats.authSource === PROVIDER_AUTH_SOURCES.customProxy;
  const sessionId = stats.authTurn?.sessionId;
  const messageId = stats.authTurn?.messageId;

  useEffect(() => {
    if (!open || !personal || !sessionId || !messageId) return;
    let active = true;
    void getProviderSubscriptionProvenance(sessionId, messageId)
      .then((provenance) => {
        if (active) setLabel({ messageId, value: provenance?.accountLabel ?? null });
      })
      .catch(() => {
        if (active) setLabel({ messageId, value: null });
      });
    return () => {
      active = false;
    };
  }, [open, personal, sessionId, messageId]);

  if (!personal || !sessionId || !messageId) return null;
  // Until the lookup answers, show nothing rather than flash the generic copy.
  return label && label.messageId === messageId ? label.value : undefined;
}

function StatRow({ label, value }: { label: string; value: string }): ReactElement {
  return (
    <div className="contents">
      <dt className="font-medium text-foreground">{label}</dt>
      <dd className="text-right tabular-nums text-muted-foreground">{value}</dd>
    </div>
  );
}

function formatRunCost(value: number | undefined): string {
  if (value === undefined) return "Not reported";
  return `$${value.toFixed(4)}`;
}
