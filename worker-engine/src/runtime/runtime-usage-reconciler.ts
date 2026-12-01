// worker-engine/src/runtime/runtime-usage-reconciler.ts
//
// Settles broker-observed runtime LLM usage (runtime_llm_usage, migration 145)
// against turn-reported billing rows (usage_records tagged with
// runtime_server_id, migration 144) and bills the team for the unattributed
// excess — the leaked/abused rt_ token case, crashed turns, and any droplet
// under-reporting. Honest turns net to ~$0 and settle unbilled.
//
// Design invariants (plan-review B1/B2/B3/NB2):
// - DELAYED, DB-driven: rows are eligible only once their token is terminal
//   (revoked or expired) AND a grace window has passed, so late fire-and-forget
//   recorder writes have landed before netting. No turn-end reconcile exists.
// - "Reported" is durable: SUM of tagged usage_records in the token window —
//   never in-memory session cost.
// - The WHOLE sweep runs under one session-scoped advisory lock. Row-level
//   SKIP LOCKED would be unsound here: two sweeps splitting one
//   (session, server) group would each subtract the full reported sum.
// - The excess INSERT is strict and transactional with the settle marks; the
//   swallow-errors usageStore.insert path is deliberately NOT used — a failed
//   bill leaves rows unreconciled for the next sweep instead of silently
//   marking money as settled.

import type { PoolClient } from "pg";
import { turnPayerTeamIdSql } from "@/billing/turn-payer-team.ts";
import type { PgPool } from "@/db/pool.ts";
import { CURSOR_USAGE_MODEL_LIKE } from "@/monitoring/cursor/ledger-usage.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("runtime-usage-reconciler");

// Billing contract (named, characterization-tested). Excess is billed only when
// it clears BOTH the absolute floor and the ratio band — the band absorbs
// sdk-vs-pricing-table drift on honest turns, the floor absorbs rounding noise.
// With no reported Studio charge, bill every positive first debit.
export const RUNTIME_PROXY_EXCESS_MIN_USD = 0.05;
export const RUNTIME_PROXY_EXCESS_MIN_RATIO = 0.1;
/** Wire-visible model name on billed excess rows (usage_records.model). */
export const RUNTIME_PROXY_EXCESS_MODEL = "runtime/proxy-unattributed";
/** Wait after a token turns terminal before its rows are netted (late writes). */
export const RUNTIME_USAGE_RECONCILE_GRACE_MS = 5 * 60 * 1000;
export const RUNTIME_USAGE_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
/** pg advisory lock key for the sweep singleton (arbitrary, stable). */
export const RUNTIME_USAGE_SWEEP_LOCK_KEY = 874_512_001;
/** After this, rows whose session/task was deleted settle unbilled (loud) instead of retrying forever. */
export const RUNTIME_USAGE_ATTRIBUTION_MAX_AGE_DAYS = 14;

export interface ExcessDecision {
  observedUsd: number;
  reportedUsd: number;
  excessUsd: number;
  bill: boolean;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** First charges bill fully; existing parser charges retain the drift tolerance. */
export function decideExcess(observedUsd: number, reportedUsd: number): ExcessDecision {
  const excessUsd = round6(observedUsd - reportedUsd);
  if (reportedUsd <= 0) return { observedUsd, reportedUsd, excessUsd, bill: excessUsd > 0 };
  const threshold = Math.max(RUNTIME_PROXY_EXCESS_MIN_USD, observedUsd * RUNTIME_PROXY_EXCESS_MIN_RATIO);
  return { observedUsd, reportedUsd, excessUsd, bill: excessUsd > threshold };
}

export interface SweepResult {
  /** True when another sweep held the advisory lock — nothing was scanned. */
  skipped: boolean;
  groups: number;
  billedGroups: number;
  billedUsd: number;
  settledRows: number;
  /** Rows settled unbilled because their session/task no longer exists. */
  escapedRows: number;
}

/** A token is unusable from the earlier of revocation and expiry. */
const TOKEN_TERMINAL_SQL = "LEAST(t.expires_at, COALESCE(t.revoked_at, t.expires_at))";

const ELIGIBLE_GROUPS_SQL = `
  SELECT u.server_id, u.session_id, t.turn_id
    FROM runtime_llm_usage u
    JOIN runtime_tokens t ON t.id = u.token_id
   WHERE u.reconciled_at IS NULL
     AND ${TOKEN_TERMINAL_SQL} + make_interval(secs => $1) < NOW()
   GROUP BY u.server_id, u.session_id, t.turn_id`;

const LOCK_GROUP_ROWS_SQL = `
  SELECT u.id, u.reconciled_at,
         COALESCE(u.provider_cost_usd, u.cost_usd) AS effective_cost_usd,
         t.created_at AS token_created_at,
         ${TOKEN_TERMINAL_SQL} AS token_terminal_at,
         u.recorded_at
    FROM runtime_llm_usage u
    JOIN runtime_tokens t ON t.id = u.token_id
   WHERE (u.reconciled_at IS NULL OR $4::uuid IS NOT NULL)
     AND t.turn_id IS NOT DISTINCT FROM $4::uuid
     AND u.server_id = $1
     AND u.session_id IS NOT DISTINCT FROM $2
     AND ${TOKEN_TERMINAL_SQL} + make_interval(secs => $3) < NOW()
   FOR UPDATE OF u`;

// Cursor rows are excluded: the broker never observes Cursor traffic, so a
// billed Cursor row in the same turn must not mask a broker-observed excess.
const REPORTED_SUM_SQL = `
  SELECT COALESCE(SUM(studio_billable_cost_usd), 0)::text AS reported
    FROM usage_records
   WHERE session_id = $1
     AND runtime_server_id = $2
     AND type = 'token'
     AND model NOT LIKE $7
     AND (
       ($6::uuid IS NOT NULL AND raw_usage_json->>'message_id' = $6::text)
       OR ($6::uuid IS NULL AND recorded_at >= $3 AND recorded_at <= $4 AND model <> $5)
     )`;

// Modern turns charge their persisted user-message author (and the team that turn was
// admitted against, recorded on that message: `turnPayerTeamIdSql`), never the task creator.
// This sweep settles after a grace window, so the live rule could name another team by now.
// Missing/mismatched authors remain unattributed; only historical no-turn rows use
// task ownership. Joining users avoids casting untrusted JSON to UUID.
const INSERT_EXCESS_SQL = `
  INSERT INTO usage_records (
    session_id, user_id, team_id, type, model,
    input_tokens, output_tokens,
    cache_creation_input_tokens, cache_read_input_tokens,
    cost_usd, cost_usd_source, raw_usage_json, runtime_server_id
  )
  SELECT $1, CASE WHEN $6::uuid IS NULL THEN t.created_by ELSE actor.id END,
         ${turnPayerTeamIdSql("t", "CASE WHEN $6::uuid IS NULL THEN t.created_by ELSE actor.id END", "m.id")}, 'token', $2,
         0, 0,
         0, 0,
         $3, 'local_estimate', $4::jsonb, $5
    FROM agent_sessions s
    JOIN tasks t ON s.task_id = t.id
    LEFT JOIN agent_messages m ON m.id = $6::uuid
      AND m.session_id = s.id AND m.role = 'user' AND m.message_type IN ('message', 'agent_answer')
    LEFT JOIN users actor ON actor.id::text = m.content #>> '{author,id}'
   WHERE s.id = $1
     AND ($6::uuid IS NULL OR actor.id IS NOT NULL)
  RETURNING id`;

const SETTLE_ROWS_SQL = `
  UPDATE runtime_llm_usage
     SET reconciled_at = NOW(), billed_usage_record_id = $1
   WHERE id = ANY($2::uuid[])`;

interface LockedUsageRow {
  id: string;
  reconciled_at: Date | null;
  effective_cost_usd: string;
  token_created_at: Date;
  token_terminal_at: Date;
  recorded_at: Date;
}

interface GroupTallies {
  billedGroups: number;
  billedUsd: number;
  settledRows: number;
  escapedRows: number;
}

export interface SweepDeps {
  pool: PgPool;
}

export async function sweepRuntimeLlmUsage(deps: SweepDeps): Promise<SweepResult> {
  const result: SweepResult = {
    skipped: false,
    groups: 0,
    billedGroups: 0,
    billedUsd: 0,
    settledRows: 0,
    escapedRows: 0,
  };
  const client = await deps.pool.connect();
  try {
    // Session-scoped singleton lock: held across every group transaction so a
    // concurrent sweep can never see a partial group (NB2).
    const lock = await client.query(`SELECT pg_try_advisory_lock($1) AS locked`, [RUNTIME_USAGE_SWEEP_LOCK_KEY]);
    if (lock.rows[0]?.locked !== true) {
      result.skipped = true;
      return result;
    }
    try {
      const graceSecs = RUNTIME_USAGE_RECONCILE_GRACE_MS / 1000;
      const groups = await client.query(ELIGIBLE_GROUPS_SQL, [graceSecs]);
      result.groups = groups.rows.length;
      for (const group of groups.rows as Array<{
        server_id: string;
        session_id: string | null;
        turn_id: string | null;
      }>) {
        try {
          await reconcileGroup(client, group, result);
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          log.error("runtime usage group reconcile failed — rows stay unreconciled for the next sweep", {
            server_id: group.server_id,
            session_id: group.session_id,
            error: String(err),
          });
        }
      }
    } finally {
      await client.query(`SELECT pg_advisory_unlock($1)`, [RUNTIME_USAGE_SWEEP_LOCK_KEY]).catch(() => {});
    }
  } finally {
    client.release();
  }
  if (result.groups > 0) {
    // One aggregate line per sweep — never per group.
    log.info("runtime usage sweep", { ...result });
  }
  return result;
}

async function reconcileGroup(
  client: PoolClient,
  group: { server_id: string; session_id: string | null; turn_id: string | null },
  tallies: GroupTallies,
): Promise<void> {
  const graceSecs = RUNTIME_USAGE_RECONCILE_GRACE_MS / 1000;
  await client.query("BEGIN");
  const locked = await client.query(LOCK_GROUP_ROWS_SQL, [
    group.server_id,
    group.session_id,
    graceSecs,
    group.turn_id ?? null,
  ]);
  const rows = locked.rows as LockedUsageRow[];
  if (rows.length === 0) {
    await client.query("COMMIT");
    return;
  }
  const freshRows = rows.filter((r) => r.reconciled_at == null);
  const rowIds = freshRows.map((r) => r.id);
  const observedUsd = round6(rows.reduce((sum, r) => sum + Number.parseFloat(r.effective_cost_usd), 0));
  // reduce, not Math.min(...spread): an abuse group (leaked token hammering the
  // proxy for its 6h TTL) can exceed the JS spread-argument limit and turn the
  // one group that MUST settle into a permanent RangeError retry loop.
  const windowStartMs = rows.reduce((min, r) => Math.min(min, r.token_created_at.getTime()), Infinity);
  const windowEndMs = rows.reduce((max, r) => Math.max(max, r.token_terminal_at.getTime()), 0);
  const windowStart = new Date(windowStartMs);
  const windowEnd = new Date(windowEndMs + RUNTIME_USAGE_RECONCILE_GRACE_MS);

  // Rows with no session cannot be attributed (usage_records requires run XOR
  // session). LLM-audience tokens always carry one — settle loudly if not.
  if (group.session_id === null) {
    await client.query(SETTLE_ROWS_SQL, [null, rowIds]);
    await client.query("COMMIT");
    tallies.escapedRows += rowIds.length;
    log.error("runtime usage rows had no session — settled unbilled", {
      server_id: group.server_id,
      row_count: rows.length,
      observed_usd: observedUsd,
    });
    return;
  }

  const reportedRes = await client.query(REPORTED_SUM_SQL, [
    group.session_id,
    group.server_id,
    windowStart,
    windowEnd,
    RUNTIME_PROXY_EXCESS_MODEL,
    group.turn_id ?? null,
    CURSOR_USAGE_MODEL_LIKE,
  ]);
  const reportedUsd = round6(Number.parseFloat(reportedRes.rows[0]?.reported ?? "0"));
  // Already-settled observations are an accounting floor, not new debt. This
  // also preserves historical settlements whose broker debit predates message_id
  // attribution; a late observation must not reprice those older rows.
  const settledObservedUsd = group.turn_id
    ? round6(
        rows
          .filter((r) => r.reconciled_at != null)
          .reduce((sum, r) => sum + Number.parseFloat(r.effective_cost_usd), 0),
      )
    : 0;
  const decision = decideExcess(
    round6(observedUsd - settledObservedUsd),
    round6(Math.max(0, reportedUsd - settledObservedUsd)),
  );

  if (!decision.bill) {
    await client.query(SETTLE_ROWS_SQL, [null, rowIds]);
    await client.query("COMMIT");
    tallies.settledRows += rowIds.length;
    return;
  }

  const inserted = await client.query(INSERT_EXCESS_SQL, [
    group.session_id,
    RUNTIME_PROXY_EXCESS_MODEL,
    decision.excessUsd,
    JSON.stringify({
      ...(group.turn_id ? { message_id: group.turn_id } : {}),
      observed_usd: decision.observedUsd,
      reported_usd: decision.reportedUsd,
      ...(group.turn_id ? { settled_observed_usd: settledObservedUsd } : {}),
      row_count: freshRows.length,
      window_start: windowStart.toISOString(),
      window_end: windowEnd.toISOString(),
    }),
    group.server_id,
    group.turn_id ?? null,
  ]);
  const billedId = (inserted.rows[0] as { id?: string } | undefined)?.id;
  if (!billedId) {
    // Session/task deleted: retry young rows (transient states), escape stale
    // ones so they don't churn the sweep forever.
    const oldestMs = freshRows.reduce((min, r) => Math.min(min, r.recorded_at.getTime()), Infinity);
    const maxAgeMs = RUNTIME_USAGE_ATTRIBUTION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    if (Date.now() - oldestMs > maxAgeMs) {
      await client.query(SETTLE_ROWS_SQL, [null, rowIds]);
      await client.query("COMMIT");
      tallies.escapedRows += rowIds.length;
      log.error("runtime usage excess could not be attributed (session deleted) — settled unbilled", {
        server_id: group.server_id,
        session_id: group.session_id,
        excess_usd: decision.excessUsd,
      });
    } else {
      await client.query("ROLLBACK");
      log.warn("runtime usage excess attribution missed — will retry", {
        server_id: group.server_id,
        session_id: group.session_id,
        excess_usd: decision.excessUsd,
      });
    }
    return;
  }
  await client.query(SETTLE_ROWS_SQL, [billedId, rowIds]);
  await client.query("COMMIT");
  tallies.billedGroups += 1;
  tallies.billedUsd = round6(tallies.billedUsd + decision.excessUsd);
  tallies.settledRows += rowIds.length;
  log.warn("billed runtime proxy excess to team", {
    server_id: group.server_id,
    session_id: group.session_id,
    observed_usd: decision.observedUsd,
    reported_usd: decision.reportedUsd,
    excess_usd: decision.excessUsd,
    usage_record_id: billedId,
  });
}
