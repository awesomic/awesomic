/**
 * Auto-compaction trigger. Decides, before a turn runs, whether a session's
 * context has grown near the selected model's context window since its last
 * compaction.
 *
 * Signal: the session's current context size (estimateSessionContextTokens) —
 * the provider-reported prompt of the root agent's latest request, or a
 * transcript estimate where no provider report exists. Never a sum of billed
 * usage: a cold prompt cache re-writes the whole prefix on every turn, so a
 * usage sum counts the same context once per turn.
 */

import {
  OPENCODE_GLM_5_3_CONTEXT_WINDOW_TOKENS,
  OPENCODE_GLM_5_3_MODEL_ID,
  OPENCODE_KIMI_K3_CONTEXT_WINDOW_TOKENS,
} from "@/agent/model-ids.ts";
import type { PgPool } from "@/db/pool.ts";
import type { CompactTriggerSource } from "@/shared/types/events.ts";

/** Conservative window for unknown/future model ids. Unknown ids never fail a turn. */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 200_000;

/**
 * Explicit windows for every model accepted by AGENT_MODELS_BY_PROVIDER.
 *
 * Source notes:
 * - OpenAI official model pages: GPT-5.5 is 1,050,000 and GPT-5.3-Codex is
 *   400,000. Studio's Sol/Terra/Luna tiers inherit the GPT-5.5 window.
 * - Anthropic official model/context documentation: the current Opus/Sonnet
 *   long-context family is 1,000,000 and Haiku 4.5 is 200,000. Studio aliases
 *   Fable 5.1, Fable 5, and retired Opus/Sonnet ids inherit their family window;
 *   the Fable 5.2 model page states 1,000,000 directly.
 * - The backend OpenRouter catalog supplies GLM 5.2's 1,000,000 window;
 *   OpenRouter's model list supplies GLM 5.3's 1,048,576 (2026-10-07); Kimi
 *   K3 reuses the provider's existing named 1,048,576-token constant.
 * - Cursor aliases inherit the cited underlying vendor model window. Cursor's
 *   documentation supplies Composer 2.5's conservative ordinary 200,000;
 *   Google supplies Gemini 3.8 Flash and 3.1 Pro at 1,048,576; xAI supplies
 *   Grok 4.6 at 500,000; Cursor's Grok 4.7 page supplies its 256,000 standard
 *   window (Cursor bills requests above it at 2x); Z.ai supplies GLM 5.2 Max at
 *   1,000,000.
 */
export const CONTEXT_WINDOW_TOKENS_BY_MODEL = {
  // OpenAI official GPT-6 Astra, GPT-6.1 Sol, GPT-6.1 Terra and GPT-6 Luna model pages.
  "gpt-6-astra": 1_050_000,
  "gpt-6.1-sol": 1_050_000,
  "gpt-6.1-terra": 1_050_000,
  "gpt-6-luna": 1_050_000,
  // OpenAI official GPT-5.5 model page.
  "gpt-5.5": 1_050_000,
  // Studio tiers inherit GPT-5.5's documented window.
  "gpt-5.6-sol": 1_050_000,
  "gpt-5.6-terra": 1_050_000,
  "gpt-5.6-luna": 1_050_000,
  // OpenAI official GPT-5.3-Codex model page.
  "gpt-5.3-codex": 400_000,

  // Existing backend/OpenRouter model catalog.
  [OPENCODE_GLM_5_3_MODEL_ID]: OPENCODE_GLM_5_3_CONTEXT_WINDOW_TOKENS,
  "z-ai/glm-5.2": 1_000_000,
  "moonshotai/kimi-k3": OPENCODE_KIMI_K3_CONTEXT_WINDOW_TOKENS,

  // Anthropic official Fable 5.2 model page.
  "claude-fable-5-2": 1_000_000,
  // Studio alias inheriting the documented long-context Claude family window.
  "claude-fable-5-1": 1_000_000,
  "claude-fable-5": 1_000_000,
  // Anthropic official model/context documentation and matching Studio aliases.
  "claude-opus-5-5": 1_000_000,
  "claude-opus-5": 1_000_000,
  "claude-opus-4-8[1m]": 1_000_000,
  "claude-sonnet-5-5": 1_000_000,
  "claude-sonnet-5": 1_000_000,
  "claude-sonnet-4-6": 1_000_000,
  "claude-haiku-5-5": 1_000_000,
  "claude-haiku-4-5": 200_000,

  // Cursor documentation: conservative ordinary Composer context window.
  "cursor/composer-2.5": 200_000,
  // Explicit aliases inheriting the Anthropic values above.
  "cursor/claude-opus-4-8-high": 1_000_000,
  "cursor/claude-opus-5-high": 1_000_000,
  "cursor/claude-fable-5-high": 1_000_000,
  "cursor/claude-sonnet-5-high": 1_000_000,
  // Explicit aliases inheriting the OpenAI values above.
  "cursor/gpt-5.5-high": 1_050_000,
  "cursor/gpt-5.6-sol-high": 1_050_000,
  "cursor/gpt-5.6-terra-high": 1_050_000,
  "cursor/gpt-5.6-luna-high": 1_050_000,
  "cursor/gpt-5.3-codex": 400_000,
  // Explicit aliases inheriting the backend/OpenRouter values above.
  "cursor/glm-5.2-high": 1_000_000,
  "cursor/kimi-k3-high": OPENCODE_KIMI_K3_CONTEXT_WINDOW_TOKENS,
  // Google official model docs.
  "cursor/gemini-3.8-flash-high": 1_048_576,
  "cursor/gemini-3.7-flash-high": 1_048_576,
  "cursor/gemini-3.1-pro": 1_000_000,
  // xAI official model docs.
  "cursor/cursor-grok-4.6-high": 500_000,
  // Cursor's standard window (cursor.com/docs/models/grok-4-7).
  "cursor/grok-4.7-high": 256_000,
  // Z.ai official model docs.
  "cursor/glm-5.2-max": 1_000_000,
} as const satisfies Readonly<Record<string, number>>;

/** Resolve a known window or conservatively support an unknown future model. */
export function contextWindowTokensForModel(model: string): number {
  return (CONTEXT_WINDOW_TOKENS_BY_MODEL as Readonly<Record<string, number>>)[model] ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
}

/**
 * Compute the per-turn threshold from the selected model's real context window.
 * An exact zero fraction is the disable switch. The retired absolute cap
 * (`AGENT_AUTO_COMPACT_TOKENS`) is deliberately not consulted: a stale small cap
 * left in an environment must never shrink a large-window model's threshold.
 */
export function autoCompactThresholdTokens(model: string, fraction: number): number {
  if (fraction === 0) return 0;
  return Math.round(contextWindowTokensForModel(model) * fraction);
}

/** Pure trigger predicate. `thresholdTokens <= 0` disables auto-compaction. */
export function shouldAutoCompact(contextTokens: number, thresholdTokens: number): boolean {
  return thresholdTokens > 0 && contextTokens >= thresholdTokens;
}

export interface SessionContextSize {
  tokens: number;
  /** The provider's own report for the latest request, or Studio's transcript estimate. */
  source: CompactTriggerSource;
}

/** Same characters-per-token ratio as the chat's context meter (ui/src/lib/context-window-stats.ts). */
export const TRANSCRIPT_CHARS_PER_TOKEN = 4;

/**
 * Root-agent rows that are sent back to the model as conversation. Lifecycle,
 * file-card, error and thinking rows are Studio bookkeeping or are stripped by
 * the provider, so they never occupy the window.
 */
export const TRANSCRIPT_CONTEXT_MESSAGE_TYPES = [
  "message",
  "tool_use",
  "tool_result",
  "agent_question",
  "agent_answer",
  "compact_boundary",
] as const;

/**
 * The session's current context size — never a usage sum.
 *
 * Every provider adapter reports the prompt of the root agent's latest request
 * as `context.observed` (Claude and OpenCode from per-request usage, Codex from
 * its rollout's `last_token_usage`), and the worker stores the turn's last one
 * as `agent_sessions.last_context_tokens` (migration 318). That observation is
 * used whenever it was recorded after the newest compaction boundary — an older
 * one describes a transcript that no longer exists.
 *
 * Without a fresh observation — Cursor, whose CLI reports no per-request usage,
 * a turn that measured nothing, or the first turn after a compaction — the size
 * is estimated from the root transcript Studio stored since that boundary (the
 * boundary's own recap included), at the context meter's ratio.
 */
export async function estimateSessionContextTokens(pool: PgPool, sessionId: string): Promise<SessionContextSize> {
  const observed = await observedSessionContextTokens(pool, sessionId);
  if (observed !== null) return { tokens: observed, source: "observed" };

  const transcript = await pool.query<{ chars: number | string | null }>(
    `SELECT COALESCE(SUM(char_length(am.content::text)), 0) AS chars
       FROM agent_messages am
      WHERE am.session_id = $1
        AND am.subagent_id IS NULL
        AND am.message_type = ANY($2::text[])
        AND am.seq >= COALESCE(
          (SELECT b.seq
             FROM agent_messages b
            WHERE b.session_id = $1 AND b.message_type = 'compact_boundary'
            ORDER BY b.seq DESC
            LIMIT 1),
          0
        )`,
    [sessionId, TRANSCRIPT_CONTEXT_MESSAGE_TYPES],
  );
  return {
    tokens: Math.ceil(toNumber(transcript.rows[0]?.chars) / TRANSCRIPT_CHARS_PER_TOKEN),
    source: "transcript_estimate",
  };
}

/**
 * The provider-reported prompt of the root agent's latest request
 * (`agent_sessions.last_context_tokens`), or null when none was recorded after
 * the newest compaction boundary. The chat's context meter shows the same value.
 */
export async function observedSessionContextTokens(pool: PgPool, sessionId: string): Promise<number | null> {
  const observed = await pool.query<{ tokens: number | string | null; fresh: boolean | null }>(
    `SELECT s.last_context_tokens AS tokens,
            s.last_context_tokens_at > COALESCE(
              (SELECT am.created_at
                 FROM agent_messages am
                WHERE am.session_id = s.id AND am.message_type = 'compact_boundary'
                ORDER BY am.seq DESC
                LIMIT 1),
              '-infinity'::timestamptz
            ) AS fresh
       FROM agent_sessions s
      WHERE s.id = $1`,
    [sessionId],
  );
  const row = observed.rows[0];
  const tokens = toNumber(row?.tokens);
  return row?.fresh === true && tokens > 0 ? tokens : null;
}

function toNumber(raw: number | string | null | undefined): number {
  const value = typeof raw === "string" ? Number.parseFloat(raw) : raw;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
