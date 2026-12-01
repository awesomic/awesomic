import { CLOUD_RUNNER_COMPUTE_MODEL } from "@/runtime/runtime-wire.ts";
import { createLogger } from "@/shared/logger.ts";
import { CACHE_READ_MULTIPLIER, CACHE_WRITE_5M_MULTIPLIER, normalizeModelId, resolveRates } from "./pricing-table.ts";
import {
  REQUEST_TOKEN_PRICING,
  type TokenPricingGranularity,
  type TokenUsageAttempt,
  TURN_TOKEN_PRICING,
  withTokenUsageEstimate,
} from "./token-usage-attempt.ts";
import type { CostUsdSource, UsageAuthSource, UsageFundingSource, UsageStore } from "./usage-store.ts";

const log = createLogger("cost-aggregator");
export const TOKEN_USAGE_PERSISTENCE_MAX_ATTEMPTS = 3;

export class TokenUsagePersistenceError extends Error {
  constructor(cause: unknown) {
    super(`Token usage persistence failed after ${TOKEN_USAGE_PERSISTENCE_MAX_ATTEMPTS} attempts: ${String(cause)}`, {
      cause,
    });
    this.name = "TokenUsagePersistenceError";
  }
}

/** OpenAI long-context request-pricing contract (GPT-5.6, GPT-6 and GPT-6.1 tiers). */
const OPENAI_LONG_CONTEXT_MODEL_IDS = new Set([
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-6-astra",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-luna",
]);
const OPENAI_LONG_CONTEXT_INPUT_THRESHOLD_TOKENS = 272_000;
const OPENAI_LONG_CONTEXT_INPUT_MULTIPLIER = 2;
const OPENAI_LONG_CONTEXT_OUTPUT_MULTIPLIER = 1.5;
/** Haiku 5.5 prompts above 100K tokens bill every token class at 5x the base rate. */
const HAIKU_5_5_LONG_PROMPT_MODEL_ID = "claude-haiku-5-5";
const HAIKU_5_5_LONG_PROMPT_THRESHOLD_TOKENS = 100_000;
const HAIKU_5_5_LONG_PROMPT_MULTIPLIER = 5;

/** Closed `model` values for sandbox-compute usage rows. */
const SANDBOX_COMPUTE_MODELS = ["vercel_sandbox", CLOUD_RUNNER_COMPUTE_MODEL] as const;
export type SandboxComputeModel = (typeof SANDBOX_COMPUTE_MODELS)[number];
export const SANDBOX_COMPUTE_MODEL: SandboxComputeModel = "vercel_sandbox";

/** Token usage entry for an LLM API call. */
export interface TokenUsageEntry {
  run_id: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  cost_usd: number;
  studio_billable_cost_usd: number;
  cost_usd_source: CostUsdSource;
  recorded_at: string;
}

/** Image generation cost entry. */
export interface ImageGenCostEntry {
  run_id: string;
  model: string;
  cost_usd: number;
  studio_billable_cost_usd: number;
  recorded_at: string;
}

/** Per-run cost summary. */
export interface RunCost {
  run_id: string;
  claude_tokens: {
    input_tokens: number;
    output_tokens: number;
    cost_usd: number;
    calls: number;
  };
  image_gen: {
    count: number;
    cost_usd: number;
  };
  sandbox_compute: {
    count: number;
    cost_usd: number;
  };
  /** Connected-app usage (`connector_usage`), shown as "Apps". */
  connector_usage: {
    count: number;
    cost_usd: number;
  };
  total_usd: number;
}

/** Aggregate cost breakdown across all runs. */
export interface CostBreakdown {
  claude_tokens: {
    input_tokens: number;
    output_tokens: number;
    cost_usd: number;
    calls: number;
  };
  image_gen: {
    count: number;
    cost_usd: number;
  };
  sandbox_compute: {
    count: number;
    cost_usd: number;
  };
  /** Connected-app usage (`connector_usage`), shown as "Apps". */
  connector_usage: {
    count: number;
    cost_usd: number;
  };
  total_usd: number;
}

/**
 * Calculate USD cost for token usage from the authoritative pricing table.
 * Never returns a silent $0 — an unknown model resolves to a conservative
 * provider-tier fallback rate and is flagged via the returned source so the
 * caller can alert and the gap is loud (AGENTS.md § Non-negotiable implementation rules).
 *
 * Cache pricing (Anthropic writes remain multiplier-based on base input):
 * - Non-cached input: 1x
 * - Cache write (5-minute, the only TTL the project uses): 1.25x
 * - Cache read (hit): explicit model rate when published, otherwise 0.1x
 * OpenAI, Moonshot and exact Cursor and xAI rows bill cached input at the
 * model's explicit cached rate and reported writes at input.
 *
 * Long-context surcharges are per-request vendor rules: GPT-5.6/6/6.1 requests
 * above 272K total input tokens bill the full request at 2x input and 1.5x
 * output; Haiku 5.5 prompts above 100K tokens bill every class at 5x. They apply
 * only to `request` counts. Turn and child rows are per-turn totals — the sum of
 * every request (Codex running-total deltas, a collapsed Claude result, Cursor's
 * one terminal snapshot) — so they bill at base rates: a total above the
 * threshold says nothing about any one request. A single request above it inside
 * a turn is under-recovered (Studio absorbs the surcharge), except on brokered
 * routes, where the sandbox/runtime usage reconcilers bill the per-request
 * excess they observe, subject to their tolerance. Cursor's own long-input
 * surcharge (Grok 4.7 above 256K) is never applied: Cursor reports only turn
 * totals, and Cursor's Admin API dollars stay the vendor-cost truth for it.
 */
function calculateTokenCost(
  model: string,
  granularity: TokenPricingGranularity,
  inputTokens: number,
  outputTokens: number,
  cacheCreationInputTokens: number = 0,
  cacheReadInputTokens: number = 0,
): { costUsd: number; source: Extract<CostUsdSource, "local_estimate" | "fallback_unknown_model"> } {
  const { provider, rates, matched } = resolveRates(model);
  const totalInputTokens = inputTokens + cacheCreationInputTokens + cacheReadInputTokens;
  // Only per-request counts admit the surcharges. Any other granularity is a
  // sum of requests and bills base rates: an aggregate cannot prove a request
  // crossed the threshold, so it must not charge the customer as if one did.
  const { inputMultiplier, outputMultiplier } =
    granularity === REQUEST_TOKEN_PRICING ? requestMultipliers(model, totalInputTokens) : BASE_RATE_MULTIPLIERS;
  const baseCost = (inputTokens / 1_000_000) * rates.inputPerMTok * inputMultiplier;
  const outputCost = (outputTokens / 1_000_000) * rates.outputPerMTok * outputMultiplier;

  let cacheReadCost: number;
  let cacheWriteCost: number;
  const explicitCachedInputRate = rates.cachedInputPerMTok;
  // Admitted providers, named so a new one fails closed onto the 0.1x/1.25x
  // multipliers. Anthropic, Cursor and xAI are admitted only on an exact row: their
  // fallback tiers must keep the conservative multipliers (a fallback's
  // explicit cached rate is a max across unrelated rows, not a published price).
  const usesExplicitCachedInputRate =
    (provider === "openai" ||
      provider === "moonshotai" ||
      ((provider === "anthropic" || provider === "cursor" || provider === "xai") && matched === "exact")) &&
    explicitCachedInputRate !== undefined;
  if (usesExplicitCachedInputRate) {
    // OpenAI, Moonshot, Cursor (Composer 2.5: $0.20 read, no separate write
    // charge) and xAI (Grok 4.7: $0.50 read, no write charge) publish explicit
    // cached-input rates. Never infer
    // writes from uncached input: doing so could overbill requests that did not
    // write. A write is charged only when the usage event reports it
    // (Codex 0.153.4 `cache_write_input_tokens`).
    cacheReadCost = (cacheReadInputTokens / 1_000_000) * explicitCachedInputRate * inputMultiplier;
    if (rates.cacheWriteInputPerMTok !== undefined) {
      // A published write rate (GPT-6 Astra: 1.25x input) wins over the provider policy.
      cacheWriteCost = (cacheCreationInputTokens / 1_000_000) * rates.cacheWriteInputPerMTok * inputMultiplier;
    } else if (provider === "anthropic") {
      cacheWriteCost =
        (cacheCreationInputTokens / 1_000_000) * rates.inputPerMTok * CACHE_WRITE_5M_MULTIPLIER * inputMultiplier;
    } else {
      cacheWriteCost = (cacheCreationInputTokens / 1_000_000) * rates.inputPerMTok * inputMultiplier;
    }
  } else {
    cacheReadCost = (cacheReadInputTokens / 1_000_000) * rates.inputPerMTok * CACHE_READ_MULTIPLIER * inputMultiplier;
    cacheWriteCost =
      (cacheCreationInputTokens / 1_000_000) * rates.inputPerMTok * CACHE_WRITE_5M_MULTIPLIER * inputMultiplier;
  }

  const costUsd = roundCost(baseCost + cacheWriteCost + cacheReadCost + outputCost);
  if (matched !== "exact") {
    log.warn("token pricing fell back to a conservative tier — model not in pricing table", {
      provider,
      model,
      matched,
      cost_usd: costUsd,
    });
    return { costUsd, source: "fallback_unknown_model" };
  }
  return { costUsd, source: "local_estimate" };
}

const BASE_RATE_MULTIPLIERS = { inputMultiplier: 1, outputMultiplier: 1 } as const;

function requestMultipliers(
  model: string,
  totalInputTokens: number,
): { inputMultiplier: number; outputMultiplier: number } {
  const normalized = normalizeModelId(model);
  if (normalized === HAIKU_5_5_LONG_PROMPT_MODEL_ID && totalInputTokens > HAIKU_5_5_LONG_PROMPT_THRESHOLD_TOKENS) {
    return { inputMultiplier: HAIKU_5_5_LONG_PROMPT_MULTIPLIER, outputMultiplier: HAIKU_5_5_LONG_PROMPT_MULTIPLIER };
  }
  const isLongContextRequest =
    OPENAI_LONG_CONTEXT_MODEL_IDS.has(normalized) && totalInputTokens > OPENAI_LONG_CONTEXT_INPUT_THRESHOLD_TOKENS;
  return isLongContextRequest
    ? {
        inputMultiplier: OPENAI_LONG_CONTEXT_INPUT_MULTIPLIER,
        outputMultiplier: OPENAI_LONG_CONTEXT_OUTPUT_MULTIPLIER,
      }
    : BASE_RATE_MULTIPLIERS;
}

interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
}

/**
 * USD for ONE model request (broker and runtime recorders, Studio side calls),
 * from the same pricing table + cache multipliers as the persisted cost, with
 * the vendors' per-request long-context surcharges.
 */
export function estimateTokenCostUsd(model: string, tokens: TokenCounts): number {
  return estimateCostUsd(model, REQUEST_TOKEN_PRICING, tokens);
}

/**
 * USD for a turn or child-run total — the sum of many requests — at base rates.
 * The live spend guards price their running snapshots with it so they match the
 * turn row the writer bills (`recordTokenUsageAttempt` with turn pricing).
 */
export function estimateTurnTokenCostUsd(model: string, tokens: TokenCounts): number {
  return estimateCostUsd(model, TURN_TOKEN_PRICING, tokens);
}

function estimateCostUsd(model: string, granularity: TokenPricingGranularity, tokens: TokenCounts): number {
  return calculateTokenCost(
    model,
    granularity,
    tokens.inputTokens,
    tokens.outputTokens,
    tokens.cacheCreationInputTokens ?? 0,
    tokens.cacheReadInputTokens ?? 0,
  ).costUsd;
}

/**
 * Round cost to 6 decimal places to avoid floating point noise.
 */
function roundCost(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export interface UsageContext {
  phase?: string;
  role?: string;
  /** When set, persists the row keyed by agent_sessions.id (v2 path) instead of runs.id (v1 path). */
  sessionId?: string;
  /** DigitalOcean runtime server the turn ran on — tags the usage_records row (migration 144). */
  runtimeServerId?: string;
  /** Immutable turn selection, or a sub-agent's own proxy selection. Tool usage deliberately omits it. */
  providerAuthSelectionId?: string;
  authSource?: UsageAuthSource;
  fundingSource?: UsageFundingSource;
  /** Persisted root-message actor snapshot; never inferred from the task owner. */
  actorUserId?: string;
  /** The turn's root user message, whose recorded paying team the rows bill (`turnPayerTeamIdSql`). */
  turnMessageId?: string;
}

export interface MediaUsagePersistence {
  idempotencyKey?: string;
  costUsdSource?: "provider" | "local_estimate";
  onPersistenceOutcome?: (recorded: boolean) => void;
}

export interface CostAggregator {
  recordQualityFastPathHit(runId: string): void;
  getQualityFastPathHits(): number;

  recordTokenUsage(
    runId: string,
    model: string,
    inputTokens: number,
    outputTokens: number,
    ctx?: UsageContext,
    cacheCreationInputTokens?: number,
    cacheReadInputTokens?: number,
    sdkCostUSD?: number,
    rawUsageJson?: unknown,
  ): TokenUsageEntry;

  /** Await and deduplicate the durable root-turn token write before indexing it in memory. */
  recordTokenUsageAttempt(
    runId: string,
    model: string,
    inputTokens: number,
    outputTokens: number,
    ctx: UsageContext,
    cacheCreationInputTokens: number,
    cacheReadInputTokens: number,
    sdkCostUSD: number | undefined,
    rawUsageJson: unknown,
    attempt: TokenUsageAttempt,
  ): Promise<{ entry: TokenUsageEntry; inserted: boolean }>;

  recordImageGenCost(
    runId: string,
    model: string,
    costUsd: number,
    ctx?: UsageContext,
    type?: "image_gen" | "video_gen",
    persistence?: MediaUsagePersistence,
  ): ImageGenCostEntry;

  /**
   * Count one settled connected-app charge in this run's cost (raw USD). It
   * writes nothing: the apps service already wrote the `connector_usage` row
   * with the call's own payer (`insertConnectorUsage`), and a turn settling
   * the chat's ledger may belong to someone else.
   */
  recordConnectorUsageCost(sessionId: string, model: string, costUsd: number): ImageGenCostEntry;

  /**
   * Record one agent turn's Vercel Sandbox compute cost (v2 sessions only).
   * Persisted to usage_records as `sandbox_compute`, so checkQuota's per-team
   * SUM(cost_usd) deducts it from the client's balance alongside token cost.
   */
  recordSandboxComputeCost(
    sessionId: string,
    costUsd: number,
    ctx?: UsageContext,
    rawUsageJson?: unknown,
    model?: SandboxComputeModel,
  ): ImageGenCostEntry;

  getRunCost(runId: string): RunCost;
  /** Cumulative USD recorded so far for a v2 session (token + image/video + sandbox + apps). */
  getSessionCostUsd(sessionId: string): number;
  getTotalCost(): number;
  getCostBreakdown(): CostBreakdown;
  reset(): void;
}

export function createCostAggregator(usageStore?: UsageStore): CostAggregator {
  const tokenEntries: TokenUsageEntry[] = [];
  const imageEntries: ImageGenCostEntry[] = [];
  const sandboxEntries: ImageGenCostEntry[] = [];
  const connectorEntries: ImageGenCostEntry[] = [];
  let qualityFastPathHits = 0;

  /** Index: run_id -> array indices for fast per-run lookups. */
  const tokenByRun = new Map<string, number[]>();
  const imageByRun = new Map<string, number[]>();
  const sandboxByRun = new Map<string, number[]>();
  const connectorByRun = new Map<string, number[]>();

  function addTokenIndex(runId: string, index: number): void {
    const existing = tokenByRun.get(runId);
    if (existing) {
      existing.push(index);
    } else {
      tokenByRun.set(runId, [index]);
    }
  }

  function buildTokenEntry(
    runId: string,
    model: string,
    inputTokens: number,
    outputTokens: number,
    ctx: UsageContext | undefined,
    cacheCreationInputTokens: number,
    cacheReadInputTokens: number,
    sdkCostUSD: number | undefined,
    pricing: TokenPricingGranularity,
  ): TokenUsageEntry {
    let costUsd: number;
    let costUsdSource: CostUsdSource;
    // A reported $0 is trusted, not re-priced from the table: thin Studio-funded
    // turns post $0 on purpose because the broker owns their cost
    // (root-parser-token-charging.ts). A provider that misprices a model to $0
    // is fixed where it prices it (OpenCode: openCodeModelCost).
    if (typeof sdkCostUSD === "number" && sdkCostUSD >= 0) {
      costUsd = roundCost(sdkCostUSD);
      costUsdSource = "sdk";
    } else {
      const computed = calculateTokenCost(
        model,
        pricing,
        inputTokens,
        outputTokens,
        cacheCreationInputTokens,
        cacheReadInputTokens,
      );
      costUsd = computed.costUsd;
      costUsdSource = computed.source;
    }
    return {
      run_id: runId,
      model,
      input_tokens: inputTokens + cacheCreationInputTokens + cacheReadInputTokens,
      output_tokens: outputTokens,
      cache_creation_input_tokens: cacheCreationInputTokens,
      cache_read_input_tokens: cacheReadInputTokens,
      cost_usd: costUsd,
      studio_billable_cost_usd: ctx?.fundingSource === "personal_subscription" ? 0 : costUsd,
      cost_usd_source: costUsdSource,
      recorded_at: new Date().toISOString(),
    };
  }

  function addImageIndex(runId: string, index: number): void {
    const existing = imageByRun.get(runId);
    if (existing) {
      existing.push(index);
    } else {
      imageByRun.set(runId, [index]);
    }
  }

  function addSandboxIndex(runId: string, index: number): void {
    const existing = sandboxByRun.get(runId);
    if (existing) {
      existing.push(index);
    } else {
      sandboxByRun.set(runId, [index]);
    }
  }

  function addConnectorIndex(runId: string, index: number): void {
    const existing = connectorByRun.get(runId);
    if (existing) {
      existing.push(index);
    } else {
      connectorByRun.set(runId, [index]);
    }
  }

  function sumConnectorEntries(runId: string): { count: number; cost: number } {
    let count = 0;
    let cost = 0;
    for (const idx of connectorByRun.get(runId) ?? []) {
      const entry = connectorEntries[idx];
      if (!entry) continue;
      count++;
      cost += entry.cost_usd;
    }
    return { count, cost };
  }

  function buildRunCost(runId: string): RunCost {
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let tokenCostUsd = 0;
    let tokenCalls = 0;

    const tokenIndices = tokenByRun.get(runId) ?? [];
    for (const idx of tokenIndices) {
      const entry = tokenEntries[idx];
      if (!entry) continue;
      totalInputTokens += entry.input_tokens;
      totalOutputTokens += entry.output_tokens;
      tokenCostUsd += entry.cost_usd;
      tokenCalls++;
    }

    let imageCount = 0;
    let imageCostUsd = 0;

    const imageIndices = imageByRun.get(runId) ?? [];
    for (const idx of imageIndices) {
      const entry = imageEntries[idx];
      if (!entry) continue;
      imageCount++;
      imageCostUsd += entry.cost_usd;
    }

    let sandboxCount = 0;
    let sandboxCostUsd = 0;

    const sandboxIndices = sandboxByRun.get(runId) ?? [];
    for (const idx of sandboxIndices) {
      const entry = sandboxEntries[idx];
      if (!entry) continue;
      sandboxCount++;
      sandboxCostUsd += entry.cost_usd;
    }

    const connector = sumConnectorEntries(runId);

    return {
      run_id: runId,
      claude_tokens: {
        input_tokens: totalInputTokens,
        output_tokens: totalOutputTokens,
        cost_usd: roundCost(tokenCostUsd),
        calls: tokenCalls,
      },
      image_gen: {
        count: imageCount,
        cost_usd: roundCost(imageCostUsd),
      },
      sandbox_compute: {
        count: sandboxCount,
        cost_usd: roundCost(sandboxCostUsd),
      },
      connector_usage: {
        count: connector.count,
        cost_usd: roundCost(connector.cost),
      },
      total_usd: roundCost(tokenCostUsd + imageCostUsd + sandboxCostUsd + connector.cost),
    };
  }

  return {
    recordQualityFastPathHit(runId: string): void {
      qualityFastPathHits++;
      log.info("Quality fast-path hit", { run_id: runId, total_hits: qualityFastPathHits });
    },

    getQualityFastPathHits(): number {
      return qualityFastPathHits;
    },

    recordTokenUsage(
      runId: string,
      model: string,
      inputTokens: number,
      outputTokens: number,
      ctx?: UsageContext,
      cacheCreationInputTokens: number = 0,
      cacheReadInputTokens: number = 0,
      sdkCostUSD?: number,
      rawUsageJson?: unknown,
    ): TokenUsageEntry {
      const entry = buildTokenEntry(
        runId,
        model,
        inputTokens,
        outputTokens,
        ctx,
        cacheCreationInputTokens,
        cacheReadInputTokens,
        sdkCostUSD,
        REQUEST_TOKEN_PRICING,
      );

      const index = tokenEntries.length;
      tokenEntries.push(entry);
      addTokenIndex(runId, index);

      if (usageStore) {
        usageStore
          .insert({
            runId: ctx?.sessionId ? undefined : runId,
            sessionId: ctx?.sessionId,
            type: "token",
            model,
            inputTokens,
            outputTokens,
            cacheCreationTokens: cacheCreationInputTokens,
            cacheReadTokens: cacheReadInputTokens,
            costUsd: entry.cost_usd,
            costUsdSource: entry.cost_usd_source,
            rawUsageJson,
            phase: ctx?.phase,
            role: ctx?.role,
            runtimeServerId: ctx?.runtimeServerId,
            providerAuthSelectionId: ctx?.providerAuthSelectionId,
            authSource: ctx?.authSource,
            fundingSource: ctx?.fundingSource,
            actorUserId: ctx?.actorUserId,
            turnMessageId: ctx?.turnMessageId,
          })
          .catch(() => {});
      }

      return entry;
    },

    async recordTokenUsageAttempt(
      runId,
      model,
      inputTokens,
      outputTokens,
      ctx,
      cacheCreationInputTokens,
      cacheReadInputTokens,
      sdkCostUSD,
      rawUsageJson,
      attempt,
    ) {
      // Estimated tokens are recorded, never charged: $0, priced by no one,
      // and marked as an estimate on the row itself.
      const estimate = attempt.usageEstimate;
      const priced = buildTokenEntry(
        runId,
        model,
        inputTokens,
        outputTokens,
        ctx,
        cacheCreationInputTokens,
        cacheReadInputTokens,
        estimate ? 0 : sdkCostUSD,
        attempt.pricing,
      );
      const entry: TokenUsageEntry = estimate ? { ...priced, cost_usd_source: "local_estimate" } : priced;
      const writeParams = {
        sessionId: ctx.sessionId ?? runId,
        type: "token",
        model,
        inputTokens,
        outputTokens,
        cacheCreationTokens: cacheCreationInputTokens,
        cacheReadTokens: cacheReadInputTokens,
        costUsd: entry.cost_usd,
        costUsdSource: entry.cost_usd_source,
        rawUsageJson: estimate ? withTokenUsageEstimate(rawUsageJson, estimate) : rawUsageJson,
        phase: ctx.phase,
        role: ctx.role,
        runtimeServerId: ctx.runtimeServerId,
        providerAuthSelectionId: ctx.providerAuthSelectionId,
        authSource: ctx.authSource,
        fundingSource: ctx.fundingSource,
        actorUserId: ctx.actorUserId,
        messageId: attempt.messageId,
        attemptIndex: attempt.attemptIndex,
        occurrenceKey: attempt.occurrenceKey,
        codexUsageCumulative: attempt.codexUsageCumulative,
      } as const;
      let inserted = true;
      if (usageStore) {
        let lastError: unknown;
        let persisted = false;
        for (let writeAttempt = 1; writeAttempt <= TOKEN_USAGE_PERSISTENCE_MAX_ATTEMPTS; writeAttempt += 1) {
          try {
            inserted = await usageStore.insertTokenAttempt(writeParams);
            persisted = true;
            break;
          } catch (error) {
            lastError = error;
          }
        }
        if (!persisted) throw new TokenUsagePersistenceError(lastError);
      }
      if (inserted) {
        const index = tokenEntries.length;
        tokenEntries.push(entry);
        addTokenIndex(runId, index);
      }
      return { entry, inserted };
    },

    recordImageGenCost(
      runId: string,
      model: string,
      costUsd: number,
      ctx?: UsageContext,
      type: "image_gen" | "video_gen" = "image_gen",
      persistence?: MediaUsagePersistence,
    ): ImageGenCostEntry {
      const entry: ImageGenCostEntry = {
        run_id: runId,
        model,
        cost_usd: roundCost(costUsd),
        studio_billable_cost_usd: ctx?.fundingSource === "personal_subscription" ? 0 : roundCost(costUsd),
        recorded_at: new Date().toISOString(),
      };

      const index = imageEntries.length;
      imageEntries.push(entry);
      addImageIndex(runId, index);

      if (usageStore) {
        usageStore
          .insert({
            runId: ctx?.sessionId ? undefined : runId,
            sessionId: ctx?.sessionId,
            type,
            model,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: roundCost(costUsd),
            // Image/video cost is the real OpenRouter `usage.cost` surfaced
            // through the generation tool result — provider-reported, not estimated.
            costUsdSource: persistence?.costUsdSource ?? "provider",
            phase: ctx?.phase,
            role: ctx?.role,
            runtimeServerId: ctx?.runtimeServerId,
            providerAuthSelectionId: ctx?.providerAuthSelectionId,
            authSource: ctx?.authSource,
            fundingSource: ctx?.fundingSource,
            actorUserId: ctx?.actorUserId,
            turnMessageId: ctx?.turnMessageId,
            idempotencyKey: persistence?.idempotencyKey,
          })
          .then(() => persistence?.onPersistenceOutcome?.(true))
          .catch(() => persistence?.onPersistenceOutcome?.(false));
      }

      return entry;
    },

    recordConnectorUsageCost(sessionId: string, model: string, costUsd: number): ImageGenCostEntry {
      const entry: ImageGenCostEntry = {
        run_id: sessionId,
        model,
        cost_usd: roundCost(costUsd),
        // App usage is always Studio-funded: a personal provider subscription
        // never pays for Composio (usage_records_personal_funding_check).
        studio_billable_cost_usd: roundCost(costUsd),
        recorded_at: new Date().toISOString(),
      };

      const index = connectorEntries.length;
      connectorEntries.push(entry);
      addConnectorIndex(sessionId, index);
      return entry;
    },

    recordSandboxComputeCost(
      sessionId: string,
      costUsd: number,
      ctx?: UsageContext,
      rawUsageJson?: unknown,
      model: SandboxComputeModel = SANDBOX_COMPUTE_MODEL,
    ): ImageGenCostEntry {
      const entry: ImageGenCostEntry = {
        run_id: sessionId,
        model,
        cost_usd: roundCost(costUsd),
        studio_billable_cost_usd: ctx?.fundingSource === "personal_subscription" ? 0 : roundCost(costUsd),
        recorded_at: new Date().toISOString(),
      };

      const index = sandboxEntries.length;
      sandboxEntries.push(entry);
      addSandboxIndex(sessionId, index);

      if (usageStore) {
        usageStore
          .insert({
            // Sandbox compute is v2-only (per agent_sessions); the session join
            // resolves team_id/user_id so checkQuota deducts it from the balance.
            sessionId,
            type: "sandbox_compute",
            model,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: roundCost(costUsd),
            // Estimated from wall-clock + Vercel-reported active CPU (see sandbox-cost.ts).
            costUsdSource: "local_estimate",
            rawUsageJson,
            phase: ctx?.phase,
            role: ctx?.role,
            runtimeServerId: ctx?.runtimeServerId,
            providerAuthSelectionId: ctx?.providerAuthSelectionId,
            authSource: ctx?.authSource,
            fundingSource: ctx?.fundingSource,
            actorUserId: ctx?.actorUserId,
            turnMessageId: ctx?.turnMessageId,
          })
          .catch(() => {});
      }

      return entry;
    },

    getRunCost(runId: string): RunCost {
      return buildRunCost(runId);
    },

    getSessionCostUsd(sessionId: string): number {
      let total = 0;
      for (const idx of tokenByRun.get(sessionId) ?? []) {
        total += tokenEntries[idx]?.studio_billable_cost_usd ?? 0;
      }
      for (const idx of imageByRun.get(sessionId) ?? []) {
        total += imageEntries[idx]?.studio_billable_cost_usd ?? 0;
      }
      for (const idx of sandboxByRun.get(sessionId) ?? []) {
        total += sandboxEntries[idx]?.studio_billable_cost_usd ?? 0;
      }
      for (const idx of connectorByRun.get(sessionId) ?? []) {
        total += connectorEntries[idx]?.studio_billable_cost_usd ?? 0;
      }
      return roundCost(total);
    },

    getTotalCost(): number {
      let total = 0;

      for (const entry of tokenEntries) {
        total += entry.cost_usd;
      }
      for (const entry of imageEntries) {
        total += entry.cost_usd;
      }
      for (const entry of sandboxEntries) {
        total += entry.cost_usd;
      }
      for (const entry of connectorEntries) {
        total += entry.cost_usd;
      }

      return roundCost(total);
    },

    getCostBreakdown(): CostBreakdown {
      let totalInputTokens = 0;
      let totalOutputTokens = 0;
      let tokenCostUsd = 0;

      for (const entry of tokenEntries) {
        totalInputTokens += entry.input_tokens;
        totalOutputTokens += entry.output_tokens;
        tokenCostUsd += entry.cost_usd;
      }

      let imageCount = 0;
      let imageCostUsd = 0;

      for (const entry of imageEntries) {
        imageCount++;
        imageCostUsd += entry.cost_usd;
      }

      let sandboxCount = 0;
      let sandboxCostUsd = 0;

      for (const entry of sandboxEntries) {
        sandboxCount++;
        sandboxCostUsd += entry.cost_usd;
      }

      const connectorCostUsd = connectorEntries.reduce((total, entry) => total + entry.cost_usd, 0);

      return {
        claude_tokens: {
          input_tokens: totalInputTokens,
          output_tokens: totalOutputTokens,
          cost_usd: roundCost(tokenCostUsd),
          calls: tokenEntries.length,
        },
        image_gen: {
          count: imageCount,
          cost_usd: roundCost(imageCostUsd),
        },
        sandbox_compute: {
          count: sandboxCount,
          cost_usd: roundCost(sandboxCostUsd),
        },
        connector_usage: {
          count: connectorEntries.length,
          cost_usd: roundCost(connectorCostUsd),
        },
        total_usd: roundCost(tokenCostUsd + imageCostUsd + sandboxCostUsd + connectorCostUsd),
      };
    },

    reset(): void {
      tokenEntries.length = 0;
      imageEntries.length = 0;
      sandboxEntries.length = 0;
      connectorEntries.length = 0;
      tokenByRun.clear();
      imageByRun.clear();
      sandboxByRun.clear();
      connectorByRun.clear();
      qualityFastPathHits = 0;
    },
  };
}
