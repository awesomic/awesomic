// worker-engine/src/sandbox/proxy/sandbox-usage-reconciler.ts
//
// Settles broker-observed sbx_ LLM usage (sandbox_llm_usage, migration 248)
// against turn-reported billing rows (usage_records for the session) and bills
// the team for the unattributed excess. This is the sbx_ mirror of the rt_
// runtime-usage-reconciler.ts and shares its billing shape deliberately.
//
// Why EXCESS-netting, not full-cost: in the classic worker every turn — sbx_
// (Vercel-sandbox) turns included — is already parser-charged into usage_records
// (agent-worker.ts; Cursor rows too, excluded below); a vercel turn's row
// simply carries runtime_server_id = NULL. Billing the sandbox_llm_usage floor
// at full cost would double-bill every honest sbx_ turn. Netting observed broker
// cost against the parser-reported sum bills only what the parser did NOT
// attribute, so honest turns settle to ~$0 and only leaked/unattributed spend
// bills. Personal-subscription parser rows retain provider cost for reporting
// but contribute $0 Studio-billable cost, so they cannot offset a separate
// broker-funded observation.
//
// Design invariants (mirrors runtime B1/B2/B3/NB2):
// - DELAYED, DB-driven: a floor row is eligible only once recorded_at + a grace
//   window has passed, so every asynchronous peer write has landed before
//   netting. The reported window also looks back by that grace because the
//   awaited parser charge can precede the fire-and-forget broker observation.
//   The stateless sbx_ token has no terminal DB state, so recorded_at + grace is
//   the eligibility signal (rt_ uses token-terminal).
// - "Reported" is durable: SUM of the session's Studio-billable usage_records
//   over the window, never in-memory session cost. runtime_server_id IS NULL
//   scopes to the sandbox/host parser rows and excludes rt_ droplet excess rows.
// - The WHOLE sweep runs under one session-scoped advisory lock. Row-level
//   SKIP LOCKED would be unsound: two sweeps splitting one session group would
//   each subtract the full reported sum.
// - The excess INSERT is strict and transactional with the settle marks; a
//   failed bill leaves rows unreconciled for the next sweep rather than marking
//   money settled.
// - Observability-only abort estimates retain token counters with cost_usd = 0;
//   they settle normally but contribute $0 to observed billable cost.
// - Modern observations net cumulatively per persisted turn, including previous
//   broker debits, so collaborators cannot consume each other's parser offsets
//   and late observations cannot double-bill. Historical no-turn rows retain
//   session-window reconciliation.

import type { PoolClient } from "pg";
import { turnPayerTeamIdSql } from "@/billing/turn-payer-team.ts";
import type { PgPool } from "@/db/pool.ts";
import { CURSOR_USAGE_MODEL_LIKE } from "@/monitoring/cursor/ledger-usage.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("sandbox-usage-reconciler");

// Billing contract (named, characterization-tested). Parser-vs-broker excess is
// billed only when it clears BOTH the absolute floor and ratio band. When the
// parser reports zero billable cost there is no drift to absorb: every positive
// broker-observed amount is owed in full.
export const SANDBOX_PROXY_EXCESS_MIN_USD = 0.05;
export const SANDBOX_PROXY_EXCESS_MIN_RATIO = 0.1;
/** Wire-visible model name on billed excess rows (usage_records.model). */
export const SANDBOX_PROXY_EXCESS_MODEL = "sandbox/proxy-unattributed";
/** Wait after a floor row is recorded before it is netted (late parser writes). */
export const SANDBOX_USAGE_RECONCILE_GRACE_MS = 5 * 60 * 1000;
export const SANDBOX_USAGE_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
/** pg advisory lock key for the sweep singleton (arbitrary, stable, distinct from rt_). */
export const SANDBOX_USAGE_SWEEP_LOCK_KEY = 874_512_002;
/** After this, rows whose session/task was deleted settle unbilled (loud) instead of retrying forever. */
export const SANDBOX_USAGE_ATTRIBUTION_MAX_AGE_DAYS = 14;
/** Maximum number of per-model observations retained in an excess row. */
export const SANDBOX_PROXY_MODEL_ENTRY_CAP = 16;
/** Versioned raw-usage key consumed by reporting surfaces. */
export const SANDBOX_PROXY_MODEL_OBSERVATIONS_KEY = "broker_model_observations_v1";

export interface ExcessDecision {
  observedUsd: number;
  reportedUsd: number;
  excessUsd: number;
  bill: boolean;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** Pure billing decision: zero reported cost bills fully; parser drift keeps its tolerance. */
export function decideExcess(observedUsd: number, reportedUsd: number): ExcessDecision {
  const excessUsd = round6(observedUsd - reportedUsd);
  if (reportedUsd <= 0) return { observedUsd, reportedUsd, excessUsd, bill: excessUsd > 0 };
  const threshold = Math.max(SANDBOX_PROXY_EXCESS_MIN_USD, observedUsd * SANDBOX_PROXY_EXCESS_MIN_RATIO);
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

const ELIGIBLE_GROUPS_SQL = `
  SELECT u.session_id, u.turn_scope AS turn_id
    FROM sandbox_llm_usage u
   WHERE u.reconciled_at IS NULL
     AND u.recorded_at + make_interval(secs => $1) < NOW()
   GROUP BY u.session_id, u.turn_scope`;

const LOCK_GROUP_ROWS_SQL = `
  SELECT u.id, u.reconciled_at,
         u.provider,
         u.model,
         u.input_tokens,
         u.output_tokens,
         u.cache_creation_input_tokens,
         u.cache_read_input_tokens,
         u.cost_usd,
         u.provider_cost_usd,
         COALESCE(u.provider_cost_usd, u.cost_usd) AS effective_cost_usd,
         u.recorded_at
    FROM sandbox_llm_usage u
   WHERE (u.reconciled_at IS NULL OR $3::text IS NOT NULL)
     AND u.turn_scope IS NOT DISTINCT FROM $3::text
     AND u.session_id IS NOT DISTINCT FROM $1
     AND u.recorded_at + make_interval(secs => $2) < NOW()
   FOR UPDATE OF u`;

// Sandbox/host LLM parser rows carry runtime_server_id IS NULL; that scopes the
// reported sum to them and excludes rt_ droplet excess rows on the same session.
// Unlike the rt_ mirror — which filters runtime_server_id = <droplet> and so
// naturally drops non-LLM media/compute (those carry runtime_server_id IS NULL) —
// this sweep's IS NULL predicate would otherwise pull image_gen/video_gen and
// sandbox_compute rows into "already parser-reported", understating the excess and
// under-billing the LLM turn. `studio_billable_cost_usd` also excludes personal-
// subscription cost: those rows preserve provider cost_usd for reporting but cost
// Studio $0 and therefore cannot mask underreported platform spend. `type =
// 'token'` restricts the sum to LLM charges. Modern turns include prior broker
// debits for cumulative netting; legacy windows exclude this sweep's own rows.
// Cursor rows are excluded: the broker never observes Cursor traffic, so a
// billed Cursor row in the same turn (root or Fusion child) is not "already
// reported" broker spend and must not mask an Anthropic/OpenAI excess.
const REPORTED_SUM_SQL = `
  SELECT COALESCE(SUM(studio_billable_cost_usd), 0)::text AS reported
    FROM usage_records
   WHERE session_id = $1
     AND runtime_server_id IS NULL
     AND type = 'token'
     AND model NOT LIKE $6
     AND (
       ($5::text IS NOT NULL AND raw_usage_json->>'message_id' = $5::text)
       OR ($5::text IS NULL AND recorded_at >= $2 AND recorded_at <= $3 AND model <> $4)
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
    cost_usd, cost_usd_source, raw_usage_json
  )
  SELECT $1, CASE WHEN $5::text IS NULL THEN t.created_by ELSE actor.id END,
         ${turnPayerTeamIdSql("t", "CASE WHEN $5::text IS NULL THEN t.created_by ELSE actor.id END", "m.id")}, 'token', $2,
         0, 0,
         0, 0,
         $3, 'local_estimate', $4::jsonb
    FROM agent_sessions s
    JOIN tasks t ON s.task_id = t.id
    LEFT JOIN agent_messages m ON m.id::text = $5::text
      AND m.session_id = s.id AND m.role = 'user' AND m.message_type IN ('message', 'agent_answer')
    LEFT JOIN users actor ON actor.id::text = m.content #>> '{author,id}'
   WHERE s.id = $1
     AND ($5::text IS NULL OR actor.id IS NOT NULL)
  RETURNING id`;

const SETTLE_ROWS_SQL = `
  UPDATE sandbox_llm_usage
     SET reconciled_at = NOW(), billed_usage_record_id = $1
   WHERE id = ANY($2::uuid[])`;

interface LockedUsageRow {
  id: string;
  reconciled_at: Date | null;
  provider: string;
  model: string;
  input_tokens: string | number;
  output_tokens: string | number;
  cache_creation_input_tokens: string | number;
  cache_read_input_tokens: string | number;
  cost_usd: string;
  provider_cost_usd: string | null;
  effective_cost_usd: string;
  recorded_at: Date;
}

interface BrokerModelObservationEntry {
  provider: string;
  model: string;
  rows: number;
  observed_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
}

type BrokerModelObservations =
  | {
      [SANDBOX_PROXY_MODEL_OBSERVATIONS_KEY]: {
        entries: BrokerModelObservationEntry[];
        overflow: { rows: number; observed_usd: number } | null;
        top_observed_model: string;
      };
    }
  | Record<never, never>;

interface MutableBrokerModelObservationEntry extends BrokerModelObservationEntry {
  sort_key: string;
}

function numericCounter(value: string | number): number {
  return typeof value === "number" ? value : Number.parseInt(value, 10) || 0;
}

function compareSortKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function buildBrokerModelObservations(rows: LockedUsageRow[]): BrokerModelObservations {
  const byModel = new Map<string, MutableBrokerModelObservationEntry>();
  for (const row of rows) {
    const sort_key = `${row.provider}\u0000${row.model}`;
    const current = byModel.get(sort_key) ?? {
      provider: row.provider,
      model: row.model,
      rows: 0,
      observed_usd: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      sort_key,
    };
    current.rows += 1;
    current.observed_usd = round6(current.observed_usd + Number.parseFloat(row.effective_cost_usd));
    current.input_tokens += numericCounter(row.input_tokens);
    current.output_tokens += numericCounter(row.output_tokens);
    current.cache_creation_input_tokens += numericCounter(row.cache_creation_input_tokens);
    current.cache_read_input_tokens += numericCounter(row.cache_read_input_tokens);
    byModel.set(sort_key, current);
  }

  const allEntries = [...byModel.values()];
  const top = allEntries
    .slice()
    .sort((a, b) => b.observed_usd - a.observed_usd || compareSortKeys(a.sort_key, b.sort_key))[0];
  const retained = allEntries
    .slice()
    .sort((a, b) => b.observed_usd - a.observed_usd || compareSortKeys(a.sort_key, b.sort_key))
    .slice(0, SANDBOX_PROXY_MODEL_ENTRY_CAP)
    .sort((a, b) => compareSortKeys(a.sort_key, b.sort_key));
  const retainedKeys = new Set(retained.map((entry) => entry.sort_key));
  const overflowEntries = allEntries.filter((entry) => !retainedKeys.has(entry.sort_key));
  const overflow = overflowEntries.length
    ? {
        rows: overflowEntries.reduce((sum, entry) => sum + entry.rows, 0),
        observed_usd: round6(overflowEntries.reduce((sum, entry) => sum + entry.observed_usd, 0)),
      }
    : null;

  // Conservation check for the audit view. The JSON is reporting metadata:
  // a violation is loud (log.error) but must NEVER fail the billing
  // transaction, so on violation the enrichment is omitted instead of thrown.
  const retainedRows = retained.reduce((sum, entry) => sum + entry.rows, 0);
  const retainedUsd = retained.reduce((sum, entry) => sum + entry.observed_usd, 0);
  const totalObservedUsd = round6(rows.reduce((sum, row) => sum + Number.parseFloat(row.effective_cost_usd), 0));
  if (
    retainedRows + (overflow?.rows ?? 0) !== rows.length ||
    round6(retainedUsd + (overflow?.observed_usd ?? 0)) !== totalObservedUsd
  ) {
    log.error("sandbox broker model observation conservation violated — omitting enrichment", {
      row_count: rows.length,
      retained_rows: retainedRows,
      observed_usd: totalObservedUsd,
    });
    return {};
  }
  log.debug("sandbox broker model observations conserved", {
    row_count: rows.length,
    observed_usd: totalObservedUsd,
  });

  return {
    [SANDBOX_PROXY_MODEL_OBSERVATIONS_KEY]: {
      entries: retained.map(({ sort_key: _sortKey, ...entry }) => entry),
      overflow,
      top_observed_model: top?.model ?? "",
    },
  };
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

export async function sweepSandboxLlmUsage(deps: SweepDeps): Promise<SweepResult> {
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
    const lock = await client.query(`SELECT pg_try_advisory_lock($1) AS locked`, [SANDBOX_USAGE_SWEEP_LOCK_KEY]);
    if (lock.rows[0]?.locked !== true) {
      result.skipped = true;
      return result;
    }
    try {
      const graceSecs = SANDBOX_USAGE_RECONCILE_GRACE_MS / 1000;
      const groups = await client.query(ELIGIBLE_GROUPS_SQL, [graceSecs]);
      result.groups = groups.rows.length;
      for (const group of groups.rows as Array<{ session_id: string | null; turn_id: string | null }>) {
        try {
          await reconcileGroup(client, group, result);
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          log.error("sandbox usage group reconcile failed — rows stay unreconciled for the next sweep", {
            session_id: group.session_id,
            error: String(err),
          });
        }
      }
    } finally {
      await client.query(`SELECT pg_advisory_unlock($1)`, [SANDBOX_USAGE_SWEEP_LOCK_KEY]).catch(() => {});
    }
  } finally {
    client.release();
  }
  if (result.groups > 0) {
    // One aggregate line per sweep — never per group.
    log.info("sandbox usage sweep", { ...result });
  }
  return result;
}

async function reconcileGroup(
  client: PoolClient,
  group: { session_id: string | null; turn_id: string | null },
  tallies: GroupTallies,
): Promise<void> {
  const graceSecs = SANDBOX_USAGE_RECONCILE_GRACE_MS / 1000;
  await client.query("BEGIN");
  const locked = await client.query(LOCK_GROUP_ROWS_SQL, [group.session_id, graceSecs, group.turn_id ?? null]);
  const rows = locked.rows as LockedUsageRow[];
  if (rows.length === 0) {
    await client.query("COMMIT");
    return;
  }
  const freshRows = rows.filter((r) => r.reconciled_at == null);
  const rowIds = freshRows.map((r) => r.id);
  const observedUsd = round6(rows.reduce((sum, r) => sum + Number.parseFloat(r.effective_cost_usd), 0));
  // reduce, not Math.min(...spread): a large unreconciled backlog can exceed the
  // JS spread-argument limit and turn the one group that MUST settle into a
  // permanent RangeError retry loop.
  const windowStartMs = rows.reduce((min, r) => Math.min(min, r.recorded_at.getTime()), Infinity);
  const windowEndMs = rows.reduce((max, r) => Math.max(max, r.recorded_at.getTime()), 0);
  // The broker recorder resolves ownership and writes asynchronously; the
  // worker's awaited parser charge can therefore be recorded first. Mirror the
  // forward grace with a bounded lookback so that valid parser row still nets
  // against its broker observation instead of being charged twice.
  const windowStart = new Date(windowStartMs - SANDBOX_USAGE_RECONCILE_GRACE_MS);
  const windowEnd = new Date(windowEndMs + SANDBOX_USAGE_RECONCILE_GRACE_MS);

  // Rows with no session cannot be attributed (usage_records requires run XOR
  // session). sbx_ llm tokens always carry one — settle loudly if not.
  if (group.session_id === null) {
    await client.query(SETTLE_ROWS_SQL, [null, rowIds]);
    await client.query("COMMIT");
    tallies.escapedRows += rowIds.length;
    log.error("sandbox usage rows had no session — settled unbilled", {
      row_count: rows.length,
      observed_usd: observedUsd,
    });
    return;
  }

  const reportedRes = await client.query(REPORTED_SUM_SQL, [
    group.session_id,
    windowStart,
    windowEnd,
    SANDBOX_PROXY_EXCESS_MODEL,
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
    SANDBOX_PROXY_EXCESS_MODEL,
    decision.excessUsd,
    JSON.stringify({
      ...(group.turn_id ? { message_id: group.turn_id } : {}),
      observed_usd: decision.observedUsd,
      reported_usd: decision.reportedUsd,
      ...(group.turn_id ? { settled_observed_usd: settledObservedUsd } : {}),
      row_count: freshRows.length,
      window_start: windowStart.toISOString(),
      window_end: windowEnd.toISOString(),
      ...buildBrokerModelObservations(freshRows),
    }),
    group.turn_id ?? null,
  ]);
  const billedId = (inserted.rows[0] as { id?: string } | undefined)?.id;
  if (!billedId) {
    // Session/task deleted: retry young rows (transient states), escape stale
    // ones so they don't churn the sweep forever.
    const oldestMs = freshRows.reduce((min, r) => Math.min(min, r.recorded_at.getTime()), Infinity);
    const maxAgeMs = SANDBOX_USAGE_ATTRIBUTION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    if (Date.now() - oldestMs > maxAgeMs) {
      await client.query(SETTLE_ROWS_SQL, [null, rowIds]);
      await client.query("COMMIT");
      tallies.escapedRows += rowIds.length;
      log.error("sandbox usage excess could not be attributed (session deleted) — settled unbilled", {
        session_id: group.session_id,
        excess_usd: decision.excessUsd,
      });
    } else {
      await client.query("ROLLBACK");
      log.warn("sandbox usage excess attribution missed — will retry", {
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
  log.warn("billed sandbox proxy excess to team", {
    session_id: group.session_id,
    observed_usd: decision.observedUsd,
    reported_usd: decision.reportedUsd,
    excess_usd: decision.excessUsd,
    usage_record_id: billedId,
  });
}
