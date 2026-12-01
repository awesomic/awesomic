/**
 * Backfill historical Codex usage_records from CUMULATIVE thread totals to
 * per-turn DELTAS.
 *
 * Before the cumulative-usage-delta fix, every Codex turn recorded the running
 * thread total (input/cache_read/output grow monotonically within a session),
 * so admin/billing SUMs over-counted Codex ~5x (June: $2,226 → corrected $417).
 * This recomputes each row as the per-turn delta against the prior row in the
 * same session — reusing the exact runtime helper (cumulativeTurnDelta) and pricing
 * (estimateTurnTokenCostUsd) so the backfill can't drift from going-forward writes.
 *
 * NOT idempotent: it interprets the current column values as cumulative. Run it
 * exactly once, against rows written before the runtime fix deployed (the script
 * gates on a `--before` cutoff so post-fix delta rows are never touched).
 */

import { cumulativeTurnDelta } from "@/agent/providers/cumulative-usage-delta.ts";
import { estimateTurnTokenCostUsd } from "@/monitoring/cost-aggregator.ts";

/** A historical Codex/OpenAI token usage_records row, as stored (cumulative). */
export interface CodexUsageRow {
  id: string;
  /** COALESCE(session_id, run_id) — the per-thread grouping key. */
  sessionKey: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  costUsd: number;
}

export interface CodexBackfillUpdate {
  id: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  costUsd: number;
}

export interface CodexBackfillResult {
  updates: CodexBackfillUpdate[];
  rowsProcessed: number;
  sessions: number;
  oldCostUsd: number;
  newCostUsd: number;
}

/**
 * Compute the per-turn delta + repriced cost for every row.
 * `rows` MUST be ordered by (sessionKey, recorded_at ASC).
 */
export function computeCodexBackfill(rows: CodexUsageRow[]): CodexBackfillResult {
  const updates: CodexBackfillUpdate[] = [];
  const sessions = new Set<string>();
  let oldCostUsd = 0;
  let newCostUsd = 0;
  let prevKey: string | null = null;
  let prevCumulative: unknown = null;

  for (const row of rows) {
    if (row.sessionKey !== prevKey) {
      prevKey = row.sessionKey;
      prevCumulative = null;
    }
    sessions.add(row.sessionKey);

    const { delta, next } = cumulativeTurnDelta(prevCumulative, row, row.sessionKey);
    prevCumulative = next;

    const costUsd = estimateTurnTokenCostUsd(row.model, {
      inputTokens: delta.inputTokens,
      outputTokens: delta.outputTokens,
      cacheCreationInputTokens: delta.cacheCreationInputTokens,
      cacheReadInputTokens: delta.cacheReadInputTokens,
    });

    oldCostUsd += row.costUsd;
    newCostUsd += costUsd;
    updates.push({ id: row.id, ...delta, costUsd });
  }

  return { updates, rowsProcessed: rows.length, sessions: sessions.size, oldCostUsd, newCostUsd };
}
