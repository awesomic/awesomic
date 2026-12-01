// worker-engine/src/queue/brokered-media-settlement.ts
//
// Turn-side settlement of host-observed media spend.
//
// The broker records what an upstream media request actually cost
// (sandbox/proxy/brokered-media-usage.ts); this settles those charges against
// the turn's billing context. It exists so the agent worker never has to trust
// the `cost_usd` a provider wrote into an MCP tool result: a forged tool result
// drains an empty ledger and bills nothing.

import { SOMIC_APPS_RUN_TOOL } from "@/agent/capabilities/apps-tool.ts";
import type {
  BrokeredMediaLedger,
  BrokeredMediaLedgerEntry,
  BrokeredSpendCharge,
} from "@/monitoring/brokered-media-ledger.ts";
import type { CostAggregator, UsageContext } from "@/monitoring/cost-aggregator.ts";
import {
  brokeredMcpMediaUsageIdempotencyKey,
  type ExtractedUsage,
  mcpMediaUsageIdempotencyKey,
} from "@/monitoring/mcp-usage-extractor.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";

/**
 * Where a turn's media charges come from.
 *
 * `broker` is every runtime whose ImageGen reaches OpenRouter through the host
 * /proxy/openrouter broker — Vercel Sandbox and DigitalOcean runtime servers,
 * which is all deployed agent traffic. The `host` runtime hands the MCP the real
 * upstream key, so no host observation exists for it and it keeps reporting its
 * own spend through the tool result.
 */
export type MediaSpendAuthority = "broker" | "provider_reported";

export function mediaSpendAuthorityFor(runtimeBackendKind: RuntimeBackendKind): MediaSpendAuthority {
  return runtimeBackendKind === "host" ? "provider_reported" : "broker";
}

export interface BrokeredMediaSettlement {
  /**
   * Bills every charge the broker observed and this turn has not settled yet,
   * and returns the USD it added. Safe to call repeatedly: the ledger pops
   * atomically, so a concurrent call sees each charge exactly once.
   */
  settle(): Promise<number>;
}

const MEDIA_USAGE_TYPES = new Set(["image_gen", "video_gen"]);

export interface TurnMediaSpend {
  /** Handles one media tool result under this turn's billing authority. */
  route: (usage: ExtractedUsage) => void;
  /**
   * An `apps_run` result arrived: the apps service may have just charged this
   * session's ledger. Settles on every runtime (app charges are host-observed
   * everywhere), so a loop of app reads meets the chat budget mid-turn.
   */
  onAppActionResult: () => void;
  /**
   * Bills any host-observed spend the turn never saw a tool result for — a
   * crash, an interruption, or a provider that dropped the block.
   */
  settleRemaining: () => Promise<void>;
}

/**
 * Assembles one turn's media billing: which authority it answers to, how a
 * charge is recorded, and how the budget gate learns about the spend.
 */
export function createTurnMediaSpend(input: {
  runtimeBackendKind: RuntimeBackendKind;
  ledger: BrokeredMediaLedger | undefined;
  sessionId: string;
  recordBrokeredCharge: (entry: BrokeredMediaLedgerEntry) => void;
  recordProviderReportedSpend: (usage: ExtractedUsage) => void;
  onSpendSettled: () => void;
  onLedgerUnavailable: (error: unknown) => void;
  onLedgerMissing: () => void;
}): TurnMediaSpend {
  const authority = mediaSpendAuthorityFor(input.runtimeBackendKind);
  if (authority === "broker" && !input.ledger) {
    // Without the ledger a brokered turn has no billing authority at all. That
    // under-bills silently, so it is reported rather than absorbed.
    input.onLedgerMissing();
  }
  // Every runtime drains the ledger: connected-app charges are host-observed on
  // the host runtime too (the apps service always runs on the host). The host
  // runtime's own media never reaches the broker, so it adds no media entries
  // here and keeps billing media from its tool results.
  const settlement = input.ledger
    ? createBrokeredMediaSettlement({
        sessionId: input.sessionId,
        ledger: input.ledger,
        recordCharge: input.recordBrokeredCharge,
        onError: input.onLedgerUnavailable,
      })
    : null;
  const settleBrokeredSpend = async (): Promise<void> => {
    if (!settlement) return;
    if ((await settlement.settle()) > 0) input.onSpendSettled();
  };
  return {
    route: createMediaSpendRouter({
      authority,
      settleBrokeredSpend: () => void settleBrokeredSpend(),
      recordProviderReportedSpend: input.recordProviderReportedSpend,
    }),
    onAppActionResult: () => void settleBrokeredSpend(),
    settleRemaining: settleBrokeredSpend,
  };
}

interface ToolEnvelopeLike {
  content?: unknown;
}

/**
 * Pairs each `apps_run` tool use with its persisted result and says when that
 * result arrives (error or not: the call may still have been charged). Tool
 * names are the normalized `mcp__<server>__<tool>` on every provider.
 */
export function createAppActionResultObserver(): { observe(env: ToolEnvelopeLike): boolean } {
  const open = new Set<string>();
  return {
    observe(env) {
      const content = env.content;
      if (!content || typeof content !== "object") return false;
      const c = content as Record<string, unknown>;
      if (typeof c.toolUseId !== "string") return false;
      if (c.type === "tool_use") {
        if (c.toolName === SOMIC_APPS_RUN_TOOL) open.add(c.toolUseId);
        return false;
      }
      return c.type === "tool_result" && open.delete(c.toolUseId);
    },
  };
}

/**
 * Routes one media tool result to this turn's billing authority.
 *
 * On a brokered runtime the tool result is only a signal that upstream media
 * work may have finished: it triggers a settlement of what the host observed and
 * its own reported cost is discarded. That is what makes a forged or replayed
 * `cost_usd` worthless.
 */
export function createMediaSpendRouter(input: {
  authority: MediaSpendAuthority;
  settleBrokeredSpend: () => void;
  recordProviderReportedSpend: (usage: ExtractedUsage) => void;
}): (usage: ExtractedUsage) => void {
  return (usage) => {
    if (!MEDIA_USAGE_TYPES.has(usage.type)) return;
    if (input.authority === "broker") {
      input.settleBrokeredSpend();
      return;
    }
    input.recordProviderReportedSpend(usage);
  };
}

export function createBrokeredMediaSettlement(input: {
  sessionId: string;
  ledger: BrokeredMediaLedger;
  recordCharge: (entry: BrokeredMediaLedgerEntry) => void;
  onError?: (error: unknown) => void;
}): BrokeredMediaSettlement {
  // Serialized so an in-stream settlement and the final one cannot interleave
  // their drains and report their spend out of order to the budget gate.
  let pending: Promise<number> = Promise.resolve(0);
  return {
    settle(): Promise<number> {
      pending = pending.then(async () => {
        try {
          const charges = await input.ledger.drain(input.sessionId);
          let settledUsd = 0;
          for (const entry of charges) {
            input.recordCharge(entry);
            settledUsd += entry.charge.costUsd;
          }
          return settledUsd;
        } catch (error) {
          // An unreachable ledger under-bills this turn; it must not fail it.
          input.onError?.(error);
          return 0;
        }
      });
      return pending;
    },
  };
}

/**
 * Records one settled ledger charge through the recorder its kind owns. Media
 * is billed here, to the turn's usage context. A `connector_usage` charge is
 * only counted in this run's cost: the apps service already wrote its row with
 * the call's own payer (`insertConnectorUsage`), and the turn draining the
 * chat's ledger may be another member's.
 */
export function recordBrokeredSpend(input: {
  costAggregator: Pick<CostAggregator, "recordImageGenCost" | "recordConnectorUsageCost"> | undefined;
  sessionId: string;
  usageCtx: UsageContext;
  entry: BrokeredMediaLedgerEntry;
  onPersistenceFailure: (charge: BrokeredSpendCharge) => void;
}): void {
  const { charge, turnId } = input.entry;
  if (charge.kind === "connector_usage") {
    input.costAggregator?.recordConnectorUsageCost(input.sessionId, charge.model, charge.costUsd);
    return;
  }
  const onPersistenceOutcome = (recorded: boolean): void => {
    if (!recorded) input.onPersistenceFailure(charge);
  };
  input.costAggregator?.recordImageGenCost(input.sessionId, charge.model, charge.costUsd, input.usageCtx, charge.kind, {
    idempotencyKey: turnId
      ? brokeredMcpMediaUsageIdempotencyKey(input.sessionId, turnId, charge.occurrenceId)
      : mcpMediaUsageIdempotencyKey(input.sessionId, charge.occurrenceId),
    costUsdSource: "provider",
    onPersistenceOutcome,
  });
}
