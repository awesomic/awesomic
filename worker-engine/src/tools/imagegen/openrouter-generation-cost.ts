/**
 * Authoritative OpenRouter cost lookup by generation id.
 *
 * OpenRouter normally embeds the real `usage.cost` directly in the image
 * chat-completion / video poll response, but it can be absent (provider edge
 * cases) or — under BYOK — understated to OpenRouter's own fee only. In both
 * cases the canonical spend is available asynchronously by generation id from
 * `GET /api/v1/generation?id=…`, which returns `total_cost` plus, for BYOK,
 * the `upstream_inference_cost` the provider charged directly.
 *
 * Using this beats writing a flat fallback estimate when the inline cost is
 * missing (AGENTS.md § Non-negotiable implementation rules: fix the cause, not the symptom). Callers fall back to
 * the conservative flat estimate only when this also fails to resolve.
 */

import { runtimeProxySessionHeaders } from "@/runtime/runtime-wire.ts";
import { isBrokerResponseFailure, parseBrokerResponseBody } from "../broker-response.ts";
import { warn as stderrWarn } from "./log-helpers.ts";

const log = {
  warn: (msg: string, extra: Record<string, unknown> = {}) =>
    stderrWarn(msg, { component: "openrouter-generation-cost", ...extra }),
};

/** Path segment of OpenRouter's generation-stats endpoint (`GET ?id=…`). */
export const GENERATION_STATS_PATH = "generation";

/** Bounded retries to absorb the short stats-propagation lag after a job completes. */
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 800;
const DEFAULT_TIMEOUT_MS = 10_000;

export interface GenerationCostConfig {
  apiKey: string;
  baseUrl: string;
  /** Override for tests / tuning. */
  maxAttempts?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
}

interface GenerationStats {
  totalCostUsd: number;
  upstreamInferenceCostUsd: number;
  isByok: boolean;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Parse the cost-bearing fields out of a `/generation` response at the boundary. */
export function parseGenerationStats(raw: unknown): GenerationStats | null {
  if (!raw || typeof raw !== "object") return null;
  const data = (raw as Record<string, unknown>).data;
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  const totalCostUsd = numberOrNull(d.total_cost);
  if (totalCostUsd === null) return null;
  return {
    totalCostUsd,
    upstreamInferenceCostUsd: numberOrNull(d.upstream_inference_cost) ?? 0,
    isByok: d.is_byok === true,
  };
}

/**
 * The real USD spend for a generation.
 *
 * Non-BYOK: `total_cost` is what OpenRouter charged and already includes the
 * upstream inference charge — trust it, never add `upstream_inference_cost`
 * (it is a sub-component, and summing double-counts it).
 *
 * BYOK: `total_cost` is OpenRouter's surcharge only; the provider was billed
 * `upstream_inference_cost` directly on your own key, so the true spend is the
 * sum.
 */
export function realCostUsd(stats: GenerationStats): number {
  return stats.isByok ? stats.totalCostUsd + stats.upstreamInferenceCostUsd : stats.totalCostUsd;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetch the authoritative cost for a generation id. Returns `undefined` (never
 * throws) so callers can fall back to a conservative estimate. Retries on
 * `404` / network error to absorb the short propagation delay before stats
 * are queryable; any other non-2xx is treated as terminal.
 */
export async function fetchGenerationCostUsd(
  generationId: string,
  config: GenerationCostConfig,
): Promise<number | undefined> {
  if (!generationId) return undefined;

  const maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const retryDelayMs = config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const base = config.baseUrl.endsWith("/") ? config.baseUrl : `${config.baseUrl}/`;
  const url = new URL(GENERATION_STATS_PATH, base);
  url.searchParams.set("id", generationId);
  const target = url.toString();

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await sleep(retryDelayMs);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(target, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          ...runtimeProxySessionHeaders(process.env.SOMIC_SESSION_ID, process.env.SOMIC_TURN_ID),
        },
        signal: controller.signal,
      });

      // Stats lag: a freshly completed generation 404s until indexed. Retry.
      if (response.status === 404) continue;
      if (!response.ok) {
        log.warn("generation-cost lookup non-2xx", { status: response.status, generation_id: generationId });
        return undefined;
      }

      const body = parseBrokerResponseBody(response, await response.text());
      // A non-JSON 200 (a gateway page on the sandbox route) is retried like a
      // network failure, and the last attempt logs its named reason.
      if (isBrokerResponseFailure(body)) throw new Error(body.message);
      const stats = parseGenerationStats(body);
      if (!stats) {
        log.warn("generation-cost lookup malformed response", { generation_id: generationId });
        return undefined;
      }
      return realCostUsd(stats);
    } catch (error) {
      // Network / timeout — retry within budget, else give up to the fallback.
      if (attempt === maxAttempts - 1) {
        log.warn("generation-cost lookup failed", {
          generation_id: generationId,
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  // Every attempt 404'd: propagation lag outran the retry budget. This is the
  // most likely real failure, so log it (the other exits already do) rather
  // than dropping cost to the flat fallback with no trace.
  log.warn("generation-cost lookup exhausted 404 retries", { generation_id: generationId, attempts: maxAttempts });
  return undefined;
}

interface CostResolutionInput {
  /** Inline provider-reported cost from the generation / poll response, if any. */
  reported: number | undefined;
  /** True when the job ran under BYOK — inline cost is then OpenRouter's surcharge only. */
  isByok: boolean;
  /** Generation id for the authoritative `/generation` lookup. */
  generationId: string | undefined;
}

/**
 * Resolve the real USD cost for a generation. Shared by the image and video
 * clients so both media paths treat BYOK identically (AGENTS.md parity).
 *
 * - Non-BYOK with a finite inline cost: trust it — it is already the full
 *   charge, and skipping the lookup keeps the hot path fast.
 * - Otherwise (cost missing, or BYOK where inline is only OpenRouter's
 *   surcharge): look it up authoritatively by generation id.
 * - Lookup unavailable: return the non-BYOK inline value if present, else
 *   `undefined` so the worker-side conservative flat fallback applies and is
 *   flagged — never silently record a BYOK surcharge-only understatement.
 */
export async function resolveGenerationCostUsd(
  input: CostResolutionInput,
  config: GenerationCostConfig,
): Promise<number | undefined> {
  const { reported, isByok, generationId } = input;
  if (Number.isFinite(reported) && !isByok) return reported;
  if (generationId) {
    const authoritative = await fetchGenerationCostUsd(generationId, config);
    if (authoritative != null) return authoritative;
  }
  return isByok ? undefined : reported;
}
