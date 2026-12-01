// worker-engine/src/sandbox/proxy/sandbox-llm-usage-recorder.ts
//
// Persists broker-observed LLM usage (usage-capture.ts) into sandbox_llm_usage
// (migration 248) for sbx_-authenticated (Vercel-sandbox / thin) turns — the
// tamper-proof billing FLOOR parallel to runtime_llm_usage for rt_. Unlike the
// rt_ recorder there is NO DB-backed token row to key on: an sbx_ token is
// stateless-signed, so the row is keyed by the per-request attempt_id the broker
// minted at admission. The write UPSERTs on attempt_id so a double-observation
// (stream resume / worker retry double-capture) normalizes to the final
// cumulative counters instead of billing twice. Fire-and-forget from the hot
// path: an insert failure loses one floor row but must never fail or slow the
// inference passthrough. Settlement happens later in the reconciliation sweep.

import type { PgPool } from "@/db/pool.ts";
import { estimateTokenCostUsd } from "@/monitoring/cost-aggregator.ts";
import { createLogger } from "@/shared/logger.ts";
import type { ObservedLlmUsage, ProxyLlmProvider } from "./usage-capture.ts";

const log = createLogger("sandbox-llm-usage");

/** Identity of one sbx_ inference attempt the broker admitted and observed. */
export interface SandboxLlmUsageContext {
  /** Per-request id minted at admission = the reservation/idempotency key. */
  attemptId: string;
  /** Secret-free sha256(token) identity (sandboxTokenIssuer.tokenIdentity). */
  tokenIdentity: string;
  sandboxName: string;
  /** Signed token runScope (session id); the cap boundary + reconciler join key. */
  sessionId: string | null;
  /** Signed token turnScope (user-message id). */
  turnScope: string | null;
  /** Resolved at capture; nullable and settled later by the reconciler. */
  teamId: string | null;
}

/** Whether this observation may participate in billing reconciliation. */
export type SandboxLlmUsageDisposition = "billable" | "observability_only";

export type RecordSandboxLlmUsage = (
  ctx: SandboxLlmUsageContext,
  provider: ProxyLlmProvider,
  usage: ObservedLlmUsage,
  disposition?: SandboxLlmUsageDisposition,
) => void;

/** Column values for one sandbox_llm_usage upsert, priced from the local table. */
export interface SandboxLlmUsageRow {
  attemptId: string;
  tokenIdentity: string;
  sandboxName: string;
  sessionId: string | null;
  turnScope: string | null;
  teamId: string | null;
  provider: ProxyLlmProvider;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  costUsd: number;
  providerCostUsd: number | null;
}

/** Pure mapping of an observed usage into the priced row (no DB, unit-testable). */
export function buildSandboxLlmUsageRow(
  ctx: SandboxLlmUsageContext,
  provider: ProxyLlmProvider,
  usage: ObservedLlmUsage,
  disposition: SandboxLlmUsageDisposition = "billable",
): SandboxLlmUsageRow {
  // Request-byte abort estimates are useful durable diagnostics, but bytes are
  // not tokens and cannot account for prompt-cache pricing. Keep their observed
  // counters while zeroing the field the reconciler treats as billable cost.
  const billable = disposition === "billable";
  return {
    attemptId: ctx.attemptId,
    tokenIdentity: ctx.tokenIdentity,
    sandboxName: ctx.sandboxName,
    sessionId: ctx.sessionId,
    turnScope: ctx.turnScope,
    teamId: ctx.teamId,
    provider,
    model: usage.model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheCreationInputTokens: usage.cacheCreationInputTokens,
    cacheReadInputTokens: usage.cacheReadInputTokens,
    costUsd: billable
      ? estimateTokenCostUsd(usage.model, {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheCreationInputTokens: usage.cacheCreationInputTokens,
          cacheReadInputTokens: usage.cacheReadInputTokens,
        })
      : 0,
    providerCostUsd: billable ? (usage.providerCostUsd ?? null) : null,
  };
}

// Idempotent finalize: one attempt_id bills once. A second observation of the
// same attempt normalizes to the newest cumulative counters (last-writer-wins),
// never a second row. team_id is COALESCEd so a later counter-only capture never
// clears a team the first capture already resolved.
const UPSERT_SQL = `INSERT INTO sandbox_llm_usage (
  attempt_id, token_identity, sandbox_name, session_id, turn_scope, team_id,
  provider, model, input_tokens, output_tokens,
  cache_creation_input_tokens, cache_read_input_tokens, cost_usd, provider_cost_usd
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
ON CONFLICT (attempt_id) DO UPDATE SET
  token_identity = EXCLUDED.token_identity,
  sandbox_name = EXCLUDED.sandbox_name,
  session_id = EXCLUDED.session_id,
  turn_scope = EXCLUDED.turn_scope,
  team_id = COALESCE(EXCLUDED.team_id, sandbox_llm_usage.team_id),
  provider = EXCLUDED.provider,
  model = EXCLUDED.model,
  input_tokens = EXCLUDED.input_tokens,
  output_tokens = EXCLUDED.output_tokens,
  cache_creation_input_tokens = EXCLUDED.cache_creation_input_tokens,
  cache_read_input_tokens = EXCLUDED.cache_read_input_tokens,
  cost_usd = EXCLUDED.cost_usd,
  provider_cost_usd = EXCLUDED.provider_cost_usd,
  recorded_at = NOW()`;

/** Await-able upsert of one priced row. Callers on the hot path fire-and-forget it. */
export function upsertSandboxLlmUsage(pool: PgPool, row: SandboxLlmUsageRow): Promise<unknown> {
  return pool.query(UPSERT_SQL, [
    row.attemptId,
    row.tokenIdentity,
    row.sandboxName,
    row.sessionId,
    row.turnScope,
    row.teamId,
    row.provider,
    row.model,
    row.inputTokens,
    row.outputTokens,
    row.cacheCreationInputTokens,
    row.cacheReadInputTokens,
    row.costUsd,
    row.providerCostUsd,
  ]);
}

/** Resolve the owning team for an sbx_ session via its task (agent_sessions → tasks). */
export type ResolveSessionTeamId = (sessionId: string) => Promise<string | null>;

export function createSessionTeamResolver(pool: PgPool): ResolveSessionTeamId {
  return async (sessionId) => {
    const { rows } = await pool.query<{ team_id: string | null }>(
      `SELECT tasks.team_id
         FROM agent_sessions AS sessions
         JOIN tasks ON tasks.id = sessions.task_id
        WHERE sessions.id = $1`,
      [sessionId],
    );
    return rows[0]?.team_id ?? null;
  };
}

export function createSandboxLlmUsageRecorder(
  pool: PgPool,
  opts: { resolveTeamId?: ResolveSessionTeamId } = {},
): RecordSandboxLlmUsage {
  return (ctx, provider, usage, disposition = "billable") => {
    void (async () => {
      let teamId = ctx.teamId;
      if (teamId === null && ctx.sessionId && opts.resolveTeamId) {
        // Best-effort: an unresolved team leaves the row's team_id NULL for the
        // reconciler to settle, exactly as the schema allows.
        try {
          teamId = await opts.resolveTeamId(ctx.sessionId);
        } catch {
          teamId = null;
        }
      }
      await upsertSandboxLlmUsage(pool, buildSandboxLlmUsageRow({ ...ctx, teamId }, provider, usage, disposition));
    })().catch((err) => {
      log.error("sandbox llm usage observation upsert failed", {
        attempt_id: ctx.attemptId,
        sandbox_name: ctx.sandboxName,
        provider,
        model: usage.model,
        error: String(err),
      });
    });
  };
}
