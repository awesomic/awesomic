/**
 * Authoritative model pricing table — the single source of truth for token
 * rates across every provider and model the platform bills.
 *
 * Rates verified 2026-07-13 against official pricing pages:
 *   - Anthropic: https://platform.claude.com/docs/en/about-claude/pricing
 *   - OpenAI/Codex: openai.com/api/pricing + OpenRouter model pages
 *
 * Design contract (AGENTS.md § Non-negotiable implementation rules root-cause): rate lookups NEVER silently
 * return $0. An id is normalized (date suffix stripped, lowercased) before
 * lookup; a genuinely unknown model falls back to the most expensive standard
 * tier of its provider and is flagged so the gap is loud, not silent.
 *
 * Anthropic cache writes remain multiplier-based on base input: 5-minute write
 * = 1.25x and 1-hour write = 2x. Cache reads use a model's explicit rate when
 * published (Fable 5.1/5.2, Opus 5.5), otherwise 0.1x. OpenAI cache reads use each model's
 * explicit rate. Rows with a published cache-write rate (GPT-6 Astra) declare it
 * directly; other OpenAI rows keep billing writes at their input rate.
 */

import { OPENCODE_GLM_5_3_MODEL_ID, OPENCODE_KIMI_K3_MODEL_ID } from "@/agent/model-ids.ts";

export type Provider = "anthropic" | "openai" | "z-ai" | "moonshotai" | "google" | "xai" | "cursor";

export interface TokenRates {
  /** Standard (non-cached) input, USD per million tokens. */
  inputPerMTok: number;
  /** Output, USD per million tokens. */
  outputPerMTok: number;
  /** Explicit cached-input rate. Absent Anthropic rows use CACHE_READ_MULTIPLIER. */
  cachedInputPerMTok?: number;
  /** Explicit cache-write rate. Absent rows keep their provider's existing write policy. */
  cacheWriteInputPerMTok?: number;
}

/** Anthropic prompt-cache multipliers, relative to base input price. */
export const CACHE_WRITE_5M_MULTIPLIER = 1.25;
export const CACHE_WRITE_1H_MULTIPLIER = 2;
export const CACHE_READ_MULTIPLIER = 0.1;

/**
 * Anthropic per-MTok pricing. Keys are date-free canonical ids; dated ids
 * (e.g. `claude-opus-4-8-20260201`) normalize onto these.
 *
 * Opus 4.5–4.8 dropped to $5/$25 (down from the 4.1-era $15/$75). The old
 * hardcoded table still billed Opus 4.7 at $15/$75 — a 3x overcharge that was
 * the largest single source of dashboard-vs-platform drift.
 */
export const ANTHROPIC_PRICING: Record<string, TokenRates> = {
  // Fable 5.2 is $8/$40 with $0.20 cache reads (2.5% of input) — verified
  // 2026-11-11 against platform.claude.com/docs/en/models/fable-5-2/overview.
  "claude-fable-5-2": { inputPerMTok: 8, outputPerMTok: 40, cachedInputPerMTok: 0.2 },
  "claude-fable-5-1": { inputPerMTok: 10, outputPerMTok: 50, cachedInputPerMTok: 0.25 },
  "claude-fable-5": { inputPerMTok: 10, outputPerMTok: 50 },
  "claude-opus-5-5": { inputPerMTok: 4, outputPerMTok: 20, cachedInputPerMTok: 0.2 },
  // Opus 5 ships at Opus 4.8 pricing ($5/$25) — verified against the Anthropic pricing page.
  "claude-opus-5": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-opus-4-8": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-opus-4-7": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-opus-4-6": { inputPerMTok: 5, outputPerMTok: 25 },
  "claude-opus-4-5": { inputPerMTok: 5, outputPerMTok: 25 },
  // Opus 4.1 / 4 retain the legacy $15/$75 for historical usage_records rows.
  "claude-opus-4-1": { inputPerMTok: 15, outputPerMTok: 75 },
  "claude-opus-4": { inputPerMTok: 15, outputPerMTok: 75 },
  // Fast mode is premium pricing across the full context window.
  "claude-opus-4-8-fast": { inputPerMTok: 10, outputPerMTok: 50 },
  "claude-opus-4-7-fast": { inputPerMTok: 30, outputPerMTok: 150 },
  "claude-opus-4-6-fast": { inputPerMTok: 30, outputPerMTok: 150 },
  // Sonnet 5.5 is $2/$10 with $0.20 cache reads (0.1x) per the model page and
  // pricing table, verified 2026-10-07. The prompt-caching section quotes $0.10;
  // until the pages agree, billing keeps the higher published rate.
  "claude-sonnet-5-5": { inputPerMTok: 2, outputPerMTok: 10 },
  // The $2/$10 introductory price became Sonnet 5's standard price; the planned
  // 2026-09-01 increase to $3/$15 never happened (Anthropic pricing page, 2026-10-07).
  "claude-sonnet-5": { inputPerMTok: 2, outputPerMTok: 10 },
  "claude-sonnet-4-6": { inputPerMTok: 3, outputPerMTok: 15 },
  "claude-sonnet-4-5": { inputPerMTok: 3, outputPerMTok: 15 },
  "claude-sonnet-4": { inputPerMTok: 3, outputPerMTok: 15 },
  // Haiku 5.5 base rate for prompts up to 100K tokens; the cost aggregator
  // re-rates a longer prompt's whole request at 5x (verified 2026-10-07).
  "claude-haiku-5-5": { inputPerMTok: 0.1, outputPerMTok: 0.5 },
  "claude-haiku-4-5": { inputPerMTok: 1, outputPerMTok: 5 },
  // Legacy Haiku — kept for historical token_usage rows.
  "claude-haiku-4": { inputPerMTok: 0.25, outputPerMTok: 1.25 },
};

/**
 * OpenAI / Codex base per-MTok pricing (input / cached input / output), before
 * the request-level multiplier for GPT-5.6 and GPT-6 prompts above 272K input
 * tokens. The cost aggregator owns that request-level calculation.
 * GPT-5.5 and GPT-5.6 Sol are $5/$30 (cached $0.50), and GPT-5.6 Luna is
 * $1/$6 (cached $0.10). GPT-5.6 Terra is $2/$12 (cached $0.20, write $2.50) —
 * verified 2026-10-07 against developers.openai.com/api/docs/pricing.
 * GPT-6 Astra is $10/$50 (cached read $1, cache write $12.50 = 1.25x input) —
 * verified 2026-09-06 against developers.openai.com/api/docs/models/gpt-6-astra.
 * GPT-6.1 Sol is $2/$10 (cached $0.10, write $2.50) and GPT-6 Luna is
 * $0.10/$0.50 (cached $0.01, write $0.125) — verified 2026-10-07 against
 * developers.openai.com/api/docs/pricing.
 * GPT-6.1 Terra is $1/$5 (cached $0.05, 30-minute write $1.25) — verified
 * 2026-11-11 against developers.openai.com/api/docs/models/gpt-6.1-terra.
 */
export const OPENAI_PRICING: Record<string, TokenRates> = {
  "gpt-6-astra": { inputPerMTok: 10, cachedInputPerMTok: 1, cacheWriteInputPerMTok: 12.5, outputPerMTok: 50 },
  "gpt-6.1-terra": { inputPerMTok: 1, cachedInputPerMTok: 0.05, cacheWriteInputPerMTok: 1.25, outputPerMTok: 5 },
  "gpt-6.1-sol": { inputPerMTok: 2, cachedInputPerMTok: 0.1, cacheWriteInputPerMTok: 2.5, outputPerMTok: 10 },
  "gpt-6-luna": { inputPerMTok: 0.1, cachedInputPerMTok: 0.01, cacheWriteInputPerMTok: 0.125, outputPerMTok: 0.5 },
  "gpt-5": { inputPerMTok: 1.25, cachedInputPerMTok: 0.125, outputPerMTok: 10 },
  "gpt-5-codex": { inputPerMTok: 1.25, cachedInputPerMTok: 0.125, outputPerMTok: 10 },
  "gpt-5.1-codex": { inputPerMTok: 1.25, cachedInputPerMTok: 0.125, outputPerMTok: 10 },
  "gpt-5.1-codex-max": { inputPerMTok: 1.25, cachedInputPerMTok: 0.125, outputPerMTok: 10 },
  "gpt-5.2-codex": { inputPerMTok: 1.75, cachedInputPerMTok: 0.175, outputPerMTok: 14 },
  "gpt-5.3-codex": { inputPerMTok: 1.75, cachedInputPerMTok: 0.175, outputPerMTok: 14 },
  // gpt-5.4 standard — verified 2026-06-14 against developers.openai.com pricing
  // (also the Codex rate card: 62.5/6.25/375 credits at $0.04/credit). Was hitting
  // the conservative fallback before.
  "gpt-5.4": { inputPerMTok: 2.5, cachedInputPerMTok: 0.25, outputPerMTok: 15 },
  "gpt-5.5": { inputPerMTok: 5, cachedInputPerMTok: 0.5, outputPerMTok: 30 },
  "gpt-5.5-codex": { inputPerMTok: 5, cachedInputPerMTok: 0.5, outputPerMTok: 30 },
  "gpt-5.5-codex-max": { inputPerMTok: 5, cachedInputPerMTok: 0.5, outputPerMTok: 30 },
  "gpt-5.6-sol": { inputPerMTok: 5, cachedInputPerMTok: 0.5, outputPerMTok: 30 },
  "gpt-5.6-terra": { inputPerMTok: 2, cachedInputPerMTok: 0.2, cacheWriteInputPerMTok: 2.5, outputPerMTok: 12 },
  "gpt-5.6-luna": { inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 6 },
  "codex-mini-latest": { inputPerMTok: 1.5, cachedInputPerMTok: 0.375, outputPerMTok: 6 },
};

/**
 * OpenRouter-hosted Z.ai model pricing. GLM 5.2 verified 2026-06-20 against
 * https://openrouter.ai/z-ai/glm-5.2; GLM 5.3 is the first-party Z.AI endpoint
 * rate ($1.40/$4.40) verified 2026-10-07 against the OpenRouter endpoints list.
 */
export const Z_AI_PRICING: Record<string, TokenRates> = {
  [OPENCODE_GLM_5_3_MODEL_ID]: { inputPerMTok: 1.4, outputPerMTok: 4.4 },
  "z-ai/glm-5.2": { inputPerMTok: 1.2, outputPerMTok: 4.1 },
};

/** OpenRouter-hosted Moonshot AI pricing, verified 2026-07-26. */
export const MOONSHOTAI_PRICING: Record<string, TokenRates> = {
  [OPENCODE_KIMI_K3_MODEL_ID]: { inputPerMTok: 3, cachedInputPerMTok: 0.3, outputPerMTok: 15 },
};

/**
 * Google Gemini pricing via Cursor. Rates are approximate (Cursor bundles
 * them in the subscription); these are Google's published first-party rates.
 * They price the usage row a Studio-paid Cursor turn writes (#3635), so they
 * reach personal budgets and team wallets as well as the dashboard.
 */
export const GOOGLE_PRICING: Record<string, TokenRates> = {
  // Google's introductory price through 2026-12-31 (rate card, verified 2026-11-13);
  // the 2027-01-01 price is in SCHEDULED_RATE_CHANGES.
  "gemini-3.8-flash": { inputPerMTok: 0.75, outputPerMTok: 3.75 },
  // Retired (Cursor dropped the token); kept so recorded 3.7 turns stay priced.
  // Same introductory price and 2027-01-01 step as 3.8.
  "gemini-3.7-flash": { inputPerMTok: 0.75, outputPerMTok: 3.75 },
  "gemini-3.1-pro": { inputPerMTok: 2.5, outputPerMTok: 10 },
};

/**
 * Published price changes with a known start date, keyed by canonical id. From
 * `from` (00:00 UTC) a step's rates replace the table row, so a dated change
 * lands on its day instead of waiting for someone to edit the row.
 */
const SCHEDULED_RATE_CHANGES: Record<string, readonly { from: string; rates: TokenRates }[]> = {
  // Google's rate card (verified 2026-11-13): the introductory Gemini Flash price ends 2026-12-31.
  "gemini-3.8-flash": [{ from: "2027-01-01", rates: { inputPerMTok: 1.5, outputPerMTok: 7.5 } }],
  "gemini-3.7-flash": [{ from: "2027-01-01", rates: { inputPerMTok: 1.5, outputPerMTok: 7.5 } }],
};

/** The row's rates at the current time: the latest scheduled step already in effect, else the row. */
function ratesInEffect(model: string, rates: TokenRates): TokenRates {
  const now = Date.now();
  let current = rates;
  for (const step of SCHEDULED_RATE_CHANGES[model] ?? []) {
    if (Date.parse(`${step.from}T00:00:00Z`) <= now) current = step.rates;
  }
  return current;
}

/** xAI Grok pricing via Cursor — published first-party rates. */
export const XAI_PRICING: Record<string, TokenRates> = {
  "grok-4.6": { inputPerMTok: 2, outputPerMTok: 6 },
  // Grok 4.7: $2/$6 with $0.50 cached input, the rates Cursor bills Studio
  // (cursor.com/docs/models/grok-4-7, verified 2026-11-25; docs.x.ai lists the same).
  "grok-4.7": { inputPerMTok: 2, outputPerMTok: 6, cachedInputPerMTok: 0.5 },
};

/**
 * Cursor's own models, keyed by the Cursor route id (they have no first-party
 * vendor id to canonicalize to). Composer 2.5 standard rates as Cursor published
 * them on 2026-09-05; the Fast variant ($3/$15) is a different model id.
 */
export const CURSOR_PRICING: Record<string, TokenRates> = {
  "cursor/composer-2.5": { inputPerMTok: 0.5, outputPerMTok: 2.5, cachedInputPerMTok: 0.2 },
};

/**
 * A model's rates in OpenCode's per-MTok model `cost` shape. OpenCode prices a
 * turn only from that field (a declared model without one costs $0), and its
 * pinned built-in catalog predates the OpenRouter models Studio declares
 * inline, so the declaration must carry Studio's own rate. Cache reads use the
 * explicit rate or 0.1x input; cache writes the explicit rate or the input rate.
 */
export function openCodeModelCost(model: string): {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
} {
  const { rates } = resolveRates(model);
  return {
    input: rates.inputPerMTok,
    output: rates.outputPerMTok,
    cache_read: rates.cachedInputPerMTok ?? rates.inputPerMTok * CACHE_READ_MULTIPLIER,
    cache_write: rates.cacheWriteInputPerMTok ?? rates.inputPerMTok,
  };
}

export interface ResolvedRates {
  provider: Provider | "unknown";
  rates: TokenRates;
  matched: "exact" | "fallback" | "unknown";
}

const CURSOR_CANONICAL_MODEL_IDS: Record<string, string> = {
  "cursor/claude-opus-4-8-high": "claude-opus-4-8",
  "cursor/claude-opus-5-high": "claude-opus-5",
  "cursor/claude-fable-5-high": "claude-fable-5",
  "cursor/claude-sonnet-5-high": "claude-sonnet-5",
  "cursor/gpt-5.5-high": "gpt-5.5",
  "cursor/gpt-5.6-sol-high": "gpt-5.6-sol",
  "cursor/gpt-5.6-terra-high": "gpt-5.6-terra",
  "cursor/gpt-5.6-luna-high": "gpt-5.6-luna",
  "cursor/gpt-5.3-codex": "gpt-5.3-codex",
  "cursor/glm-5.2-high": "z-ai/glm-5.2",
  "cursor/kimi-k3-high": "moonshotai/kimi-k3",
  // Cursor-exclusive models → their canonical pricing ids.
  "cursor/gemini-3.8-flash-high": "gemini-3.8-flash",
  "cursor/gemini-3.7-flash-high": "gemini-3.7-flash",
  "cursor/gemini-3.1-pro": "gemini-3.1-pro",
  "cursor/cursor-grok-4.6-high": "grok-4.6",
  "cursor/grok-4.7-high": "grok-4.7",
  "cursor/glm-5.2-max": "z-ai/glm-5.2",
};

/**
 * Lowercase, trim, and strip context-window and date suffixes so id variants
 * collapse onto a canonical key:
 * - supported `cursor/<underlying>-high` ids map explicitly to their
 *   underlying model; unknown Cursor ids remain unknown.
 * - `[1m]` / `[200k]` — the 1M-context variant bills at standard rates per
 *   Anthropic's pricing page, so it shares the base model's rate.
 * - trailing `-YYYYMMDD` dated release ids.
 */
export function normalizeModelId(model: string): string {
  const normalized = model
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, "")
    .replace(/-\d{8}$/, "");

  return CURSOR_CANONICAL_MODEL_IDS[normalized] ?? normalized;
}

export function providerForModel(model: string): Provider | "unknown" {
  const norm = normalizeModelId(model);
  if (norm.startsWith("claude-")) return "anthropic";
  if (norm.startsWith("gpt-") || norm.startsWith("codex-") || /^o\d(?:-|$)/.test(norm)) return "openai";
  if (norm.startsWith("z-ai/")) return "z-ai";
  if (norm.startsWith("moonshotai/")) return "moonshotai";
  if (norm.startsWith("gemini-")) return "google";
  if (norm.startsWith("grok-")) return "xai";
  if (norm.startsWith("cursor/")) return "cursor";
  return "unknown";
}

/**
 * Most expensive STANDARD tier in a table (fast/premium variants excluded — an
 * unknown model is almost certainly a standard one). Guarantees the fallback
 * over-estimates rather than under-bills.
 */
function mostExpensiveStandard(table: Record<string, TokenRates>): TokenRates {
  let inputPerMTok = 0;
  let outputPerMTok = 0;
  let cachedInputPerMTok = 0;
  let cacheWriteInputPerMTok: number | undefined;
  for (const [model, rates] of Object.entries(table)) {
    if (model.endsWith("-fast")) continue;
    inputPerMTok = Math.max(inputPerMTok, rates.inputPerMTok);
    outputPerMTok = Math.max(outputPerMTok, rates.outputPerMTok);
    cachedInputPerMTok = Math.max(cachedInputPerMTok, rates.cachedInputPerMTok ?? 0);
    if (rates.cacheWriteInputPerMTok !== undefined) {
      cacheWriteInputPerMTok = Math.max(cacheWriteInputPerMTok ?? 0, rates.cacheWriteInputPerMTok);
    }
  }
  return {
    inputPerMTok,
    outputPerMTok,
    cachedInputPerMTok,
    ...(cacheWriteInputPerMTok !== undefined ? { cacheWriteInputPerMTok } : {}),
  };
}

const anthropicFallbackStandard = mostExpensiveStandard(ANTHROPIC_PRICING);
// Fable 5.1's lower explicit cache-read rate must not leak into unknown-model fallback billing.
const ANTHROPIC_FALLBACK: TokenRates = {
  inputPerMTok: anthropicFallbackStandard.inputPerMTok,
  outputPerMTok: anthropicFallbackStandard.outputPerMTok,
};
const OPENAI_FALLBACK = mostExpensiveStandard(OPENAI_PRICING);
const Z_AI_FALLBACK = mostExpensiveStandard(Z_AI_PRICING);
const MOONSHOTAI_FALLBACK = mostExpensiveStandard(MOONSHOTAI_PRICING);
const GOOGLE_FALLBACK = mostExpensiveStandard(GOOGLE_PRICING);
const XAI_FALLBACK = mostExpensiveStandard(XAI_PRICING);

function exactRatesForCanonicalModel(model: string): TokenRates | undefined {
  return (
    ANTHROPIC_PRICING[model] ??
    OPENAI_PRICING[model] ??
    Z_AI_PRICING[model] ??
    MOONSHOTAI_PRICING[model] ??
    GOOGLE_PRICING[model] ??
    XAI_PRICING[model]
  );
}

function cursorRoutableFallback(): TokenRates {
  const ratesByCursorModel: Record<string, TokenRates> = {};
  for (const [cursorModel, canonicalModel] of Object.entries(CURSOR_CANONICAL_MODEL_IDS)) {
    const rates = exactRatesForCanonicalModel(canonicalModel);
    if (rates) ratesByCursorModel[cursorModel] = rates;
  }
  return mostExpensiveStandard(ratesByCursorModel);
}

const CURSOR_FALLBACK = cursorRoutableFallback();
const UNKNOWN_FALLBACK = mostExpensiveStandard({
  ...ANTHROPIC_PRICING,
  ...OPENAI_PRICING,
  ...Z_AI_PRICING,
  ...MOONSHOTAI_PRICING,
  ...GOOGLE_PRICING,
  ...XAI_PRICING,
});

/**
 * Resolve token rates for any model id. Never returns zeroed rates: an
 * unrecognized model yields a conservative provider-tier fallback flagged via
 * `matched` so callers can alert and add the real rate.
 */
export function resolveRates(model: string): ResolvedRates {
  const resolved = resolveTableRates(model);
  if (resolved.matched !== "exact") return resolved;
  return { ...resolved, rates: ratesInEffect(normalizeModelId(model), resolved.rates) };
}

function resolveTableRates(model: string): ResolvedRates {
  const norm = normalizeModelId(model);
  const provider = providerForModel(norm);

  if (provider === "anthropic") {
    const exact = ANTHROPIC_PRICING[norm];
    if (exact) return { provider, rates: exact, matched: "exact" };
    return { provider, rates: ANTHROPIC_FALLBACK, matched: "fallback" };
  }
  if (provider === "openai") {
    const exact = OPENAI_PRICING[norm];
    if (exact) return { provider, rates: exact, matched: "exact" };
    return { provider, rates: OPENAI_FALLBACK, matched: "fallback" };
  }
  if (provider === "z-ai") {
    const exact = Z_AI_PRICING[norm];
    if (exact) return { provider, rates: exact, matched: "exact" };
    return { provider, rates: Z_AI_FALLBACK, matched: "fallback" };
  }
  if (provider === "moonshotai") {
    const exact = MOONSHOTAI_PRICING[norm];
    if (exact) return { provider, rates: exact, matched: "exact" };
    return { provider, rates: MOONSHOTAI_FALLBACK, matched: "fallback" };
  }
  if (provider === "google") {
    const exact = GOOGLE_PRICING[norm];
    if (exact) return { provider, rates: exact, matched: "exact" };
    return { provider, rates: GOOGLE_FALLBACK, matched: "fallback" };
  }
  if (provider === "xai") {
    const exact = XAI_PRICING[norm];
    if (exact) return { provider, rates: exact, matched: "exact" };
    return { provider, rates: XAI_FALLBACK, matched: "fallback" };
  }
  if (provider === "cursor") {
    const exact = CURSOR_PRICING[norm];
    if (exact) return { provider, rates: exact, matched: "exact" };
    return { provider, rates: CURSOR_FALLBACK, matched: "fallback" };
  }
  return { provider: "unknown", rates: UNKNOWN_FALLBACK, matched: "unknown" };
}
