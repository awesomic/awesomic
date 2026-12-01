/**
 * Daily reconciliation of app usage against Composio's own records.
 *
 * Live billing writes one `connector_usage` row per successful app call when
 * the call returns (`apps-service.ts` → `insertConnectorUsage`). This pass
 * bills what live billing could not see, under the same key so nothing bills
 * twice:
 *
 * - an execution whose result never came back (crash, lost reply, a write
 *   failure after the call), including in a chat deleted since;
 * - an Instant Tool's provider cost (`metadata.instant_charge`).
 *
 * Only successful executions are charged: Composio's `tool_calls` meter (what
 * it bills) leaves failed executions out — checked against the live meter on
 * 2026-10-14, where neither a rejected input nor an app-side error was
 * counted, though the docs say otherwise — and we bill what Composio bills
 * (D7). Failed executions still count toward each app's health.
 *
 * For every charged execution in the last 48 h without a row keyed
 * `connectorUsageIdempotencyKey("composio:<log id>")`, it maps the execution's
 * Composio session to its payer through `app_session_payers` (the person and
 * the chat's team, kept after the chat is deleted) and writes the row exactly
 * as the live write does (`insertConnectorUsage`), priced from our table. An
 * execution whose session we cannot map is counted and logged by id, never
 * guessed.
 *
 * Billing never depends on the health read reaching back far enough: when the
 * 7-day read of an app hits its page cap, the 48 h billing window is read on
 * its own, and a billing read or a session-lookup pass that still hits its cap
 * is alerted (the rest waits for the next run, which still covers it).
 *
 * Then it compares Composio's metered tool calls for the window with the rows
 * we hold for that window's executions and alerts above 2 % drift — leaving out
 * calls in Composio sessions we hold no payer for whose Composio user is a
 * Studio user id of no person here (the meter covers the whole Composio
 * project); a session with no payer that may be ours (our user's, or one whose
 * log names no valid Studio user id) gets an alert of its own — computes
 * each app's 7-day success rate (Verified apps below 90 % on ≥ 50 calls are
 * flagged and alerted; the badge itself is an overlay edit, never automatic),
 * and stores the run's summary for the admin page.
 *
 * One run at a time across every worker (session advisory lock). Logs carry
 * counts, toolkit slugs and Composio log ids only — never arguments, results
 * or people.
 */
import type Redis from "ioredis";
import type { PgPool } from "@/db/pool.ts";
import { connectorUsageIdempotencyKey, insertConnectorUsage } from "@/monitoring/connector-usage-store.ts";
import { captureWorkerIssue } from "@/monitoring/sentry.ts";
import type { WorkerConfig } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";
import { findVerifiedApp } from "./app-catalog-overlay.ts";
import {
  appCallCostUsd,
  appCallOccurrenceId,
  appCallUsageModel,
  appInstantCostUsd,
  appInstantUsageModel,
} from "./app-pricing.ts";
import { loadNoPayerOwnership, NoPayerTally } from "./app-usage-ownership.ts";
import { CONNECT_KINDS, type ConnectKind } from "./app-wire.ts";
import { ComposioError, createComposioTransport } from "./composio-client.ts";
import { type ComposioExecutionLog, type ComposioUsageLogs, createComposioUsageLogs } from "./composio-usage-logs.ts";

const log = createLogger("app-usage-reconciler");

/** pg advisory lock key for the reconciliation singleton (beside the runtime/sandbox sweeps' 874_512_00x). */
export const APP_USAGE_RECONCILE_LOCK_KEY = 874_512_003;
const HOUR_MS = 60 * 60 * 1000;
const APP_USAGE_BILLING_WINDOW_MS = 48 * HOUR_MS;
const APP_HEALTH_WINDOW_MS = 7 * 24 * HOUR_MS;
/** The window ends this long ago, so logs and the meter have caught up with the newest calls. */
const APP_USAGE_INGEST_LAG_MS = 15 * 60 * 1000;
const APP_USAGE_DRIFT_ALERT_RATIO = 0.02;
const APP_HEALTH_MIN_CALLS = 50;
const APP_HEALTH_MIN_SUCCESS_RATE = 0.9;
export const APP_USAGE_RECONCILE_INTERVAL_MS = 24 * HOUR_MS;
const APP_USAGE_RECONCILE_STARTUP_DELAY_MS = 2 * 60 * 1000;
/** Where the last run's summary lives for the admin page (Redis; 8 days so a missed day still shows the last one). */
export const APP_USAGE_RECONCILIATION_KEY = "apps:usage-reconciliation:last:v1";
const SNAPSHOT_TTL_SECONDS = 8 * 24 * 60 * 60;
/** The meter groups Composio's own (free) meta tools under this toolkit. [unconfirmed until the Day-0 spike] */
const COMPOSIO_META_TOOLKIT = "composio";
const COMPOSIO_META_TOOL_PREFIX = "COMPOSIO_";
const CHARGED_LOG_TYPE = "tool.execution";
const LOG_PAGE_SIZE = 100;
/** Pages per app for the 7-day health read (health counts only). */
const MAX_LOG_PAGES_PER_TOOLKIT = 200;
/** Pages per app for the 48 h billing read; hitting it is alerted. */
const MAX_BILLING_LOG_PAGES_PER_TOOLKIT = 2_000;
/** Per-log session lookups per run (only for unbilled executions whose listing named no session). */
const MAX_SESSION_LOOKUPS = 10_000;
const KEY_QUERY_CHUNK = 1_000;
const SAMPLE_IDS = 5;
const HEALTH_ROWS_MAX = 100;

export interface AppHealthRow {
  toolkit: string;
  verified: boolean;
  calls: number;
  succeeded: number;
  success_rate: number;
  /** A Verified app under 90 % on at least 50 calls. */
  below_threshold: boolean;
}

/** One run's summary: what the admin page shows and the run returns. Snake case: it is also the wire shape. */
export interface AppUsageReconciliation {
  ran_at: string;
  window: { from: string; to: string };
  health_window_days: number;
  /** Charged executions Composio logged in the window (meta tools excluded). */
  charged_executions: number;
  /** Of those, executions already billed before this run (live settlement or an earlier run). */
  already_billed: number;
  /** Rows this run wrote. */
  backfilled: number;
  backfilled_instant: number;
  backfilled_usd: number;
  /** Charged executions whose Composio session is not one of ours (or not stated): counted, never billed. */
  unmappable: number;
  /**
   * Of those, executions in a session we hold no payer for whose Composio user is a valid Studio user
   * id of no person here: another environment on the same Composio project, or an account deleted
   * since. Logged, never alerted, and left out of the drift. (A session with no payer whose user is
   * one of ours, or whose log names no valid Studio user id, may be ours: it stays in `unmappable`
   * and the drift, and is alerted.)
   */
  foreign_session_calls: number;
  /** Mapped executions we could not price (toolkit not in our catalog). */
  unpriced: number;
  /** Instant Tool executions whose log carried no provider cost: billed the call fee only. */
  instant_cost_missing: number;
  write_errors: number;
  /** Toolkits whose logs hit the page cap; their counts are partial. */
  truncated_toolkits: string[];
  /** Composio's metered tool calls for the window (meta tools excluded). */
  composio_calls: number;
  /** Window executions that hold a `connector_usage` row after this run. */
  billed_calls: number;
  /**
   * Unbilled share of our own calls: |own − billed_calls| / own, where own = composio_calls −
   * foreign_session_calls (1 when own is 0 but we billed).
   */
  drift_ratio: number;
  drift_alert: boolean;
  /** List-price cost of the window's charged executions we could price, at our table. */
  composio_cost_usd: number;
  /** Raw cost of our rows for the window's executions (before margin). */
  recorded_cost_usd: number;
  health: AppHealthRow[];
}

export type AppUsageReconcileResult = { skipped: true } | ({ skipped: false } & AppUsageReconciliation);

interface AppUsageReconcilerDeps {
  pool: PgPool;
  redis: Pick<Redis, "set">;
  logs: ComposioUsageLogs;
  /** Per-environment raw surcharge per call (`COMPOSIO_CALL_SURCHARGE_USD`), as live billing uses. */
  surchargeUsd: number;
  now?: () => number;
}

interface ToolkitCounts {
  calls: number;
  succeeded: number;
}

const round6 = (value: number) => Math.round(value * 1e6) / 1e6;

/** An app's own tool execution (not a Composio meta tool): it counts toward the app's health. */
function isAppExecution(entry: ComposioExecutionLog): boolean {
  return entry.type === CHARGED_LOG_TYPE && !entry.toolSlug?.startsWith(COMPOSIO_META_TOOL_PREFIX);
}

/** Each app's success rate over the health window, busiest first; Verified apps under the bar are flagged. */
export function computeAppHealth(counts: ReadonlyMap<string, ToolkitCounts>): AppHealthRow[] {
  const rows: AppHealthRow[] = [];
  for (const [toolkit, { calls, succeeded }] of counts) {
    if (calls === 0) continue;
    const successRate = succeeded / calls;
    const verified = findVerifiedApp(toolkit) !== null;
    rows.push({
      toolkit,
      verified,
      calls,
      succeeded,
      success_rate: Math.round(successRate * 10_000) / 10_000,
      below_threshold: verified && calls >= APP_HEALTH_MIN_CALLS && successRate < APP_HEALTH_MIN_SUCCESS_RATE,
    });
  }
  return rows.sort((a, b) => b.calls - a.calls || a.toolkit.localeCompare(b.toolkit));
}

export function driftRatio(composioCalls: number, billedCalls: number): number {
  if (composioCalls === 0) return billedCalls === 0 ? 0 : 1;
  return Math.round((Math.abs(composioCalls - billedCalls) / composioCalls) * 10_000) / 10_000;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

async function existingKeys(pool: PgPool, keys: readonly string[]): Promise<Map<string, number>> {
  const found = new Map<string, number>();
  for (const batch of chunks(keys, KEY_QUERY_CHUNK)) {
    const { rows } = await pool.query<{ idempotency_key: string; cost_usd: string }>(
      `SELECT idempotency_key, cost_usd FROM usage_records
        WHERE type = 'connector_usage' AND idempotency_key = ANY($1::text[])`,
      [batch],
    );
    for (const row of rows) found.set(row.idempotency_key, Number(row.cost_usd));
  }
  return found;
}

const isConnectKind = (value: string): value is ConnectKind => (CONNECT_KINDS as readonly string[]).includes(value);

/**
 * One pass over Composio's logs for one app from `fromMs`: its health counts
 * and its charged executions in the billing window. `truncated` = the page
 * cap ended the read before the logs did.
 */
async function readToolkitLogs(
  logs: ComposioUsageLogs,
  toolkit: string,
  window: { fromMs: number; billingFrom: number; to: number },
  maxPages: number,
): Promise<{ counts: ToolkitCounts; charged: ComposioExecutionLog[]; truncated: boolean }> {
  const counts: ToolkitCounts = { calls: 0, succeeded: 0 };
  const charged: ComposioExecutionLog[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await logs.listExecutions({
      fromMs: window.fromMs,
      toMs: window.to,
      toolkit,
      cursor,
      limit: LOG_PAGE_SIZE,
    });
    for (const entry of result.logs) {
      if (!isAppExecution(entry)) continue;
      counts.calls += 1;
      if (entry.status !== "success") continue;
      counts.succeeded += 1;
      // Composio meters (and bills) successful executions only.
      if (entry.at >= window.billingFrom && entry.at < window.to) {
        charged.push({ ...entry, toolkit: entry.toolkit ?? toolkit });
      }
    }
    cursor = result.nextCursor;
    if (!cursor) return { counts, charged, truncated: false };
  }
  return { counts, charged, truncated: true };
}

/**
 * One reconciliation run. Returns `{skipped: true}` when another worker holds
 * the run; a Composio or database failure throws (the daemon logs it and the
 * next run covers the same window, since every write is idempotent).
 */
export async function reconcileAppUsage(deps: AppUsageReconcilerDeps): Promise<AppUsageReconcileResult> {
  const lockClient = await deps.pool.connect();
  try {
    const lock = await lockClient.query<{ locked: boolean }>(`SELECT pg_try_advisory_lock($1) AS locked`, [
      APP_USAGE_RECONCILE_LOCK_KEY,
    ]);
    if (lock.rows[0]?.locked !== true) return { skipped: true };
    try {
      return { skipped: false, ...(await reconcileLocked(deps)) };
    } finally {
      await lockClient.query(`SELECT pg_advisory_unlock($1)`, [APP_USAGE_RECONCILE_LOCK_KEY]).catch(() => {});
    }
  } finally {
    lockClient.release();
  }
}

async function reconcileLocked(deps: AppUsageReconcilerDeps): Promise<AppUsageReconciliation> {
  const { pool, logs } = deps;
  const now = (deps.now ?? Date.now)();
  const to = now - APP_USAGE_INGEST_LAG_MS;
  const billingFrom = to - APP_USAGE_BILLING_WINDOW_MS;
  const healthFrom = to - APP_HEALTH_WINDOW_MS;

  // Composio's meter names every app that ran successfully in the health window; it leaves failed
  // executions out, so the apps people have on are read too (an app whose every call failed still
  // shows in health). Each is then read from the logs.
  const weekly = await logs.toolCallUsage({ fromMs: healthFrom, toMs: to, groupBy: "toolkit_slug" });
  const connected = await pool.query<{ toolkit: string }>(
    `SELECT DISTINCT toolkit FROM user_app_connections WHERE status = 'active' AND enabled`,
  );
  const toolkits = [
    ...new Set([
      ...weekly.groups.filter((g) => g.total > 0).map((g) => g.key.toLowerCase()),
      ...connected.rows.map((row) => row.toolkit),
    ]),
  ].filter((toolkit) => toolkit !== COMPOSIO_META_TOOLKIT);

  const healthCounts = new Map<string, ToolkitCounts>();
  const charged: ComposioExecutionLog[] = [];
  const truncatedToolkits: string[] = [];
  const billingTruncated: string[] = [];
  for (const toolkit of toolkits) {
    const read = await readToolkitLogs(
      logs,
      toolkit,
      { fromMs: healthFrom, billingFrom, to },
      MAX_LOG_PAGES_PER_TOOLKIT,
    );
    healthCounts.set(toolkit, read.counts);
    if (!read.truncated) {
      charged.push(...read.charged);
      continue;
    }
    truncatedToolkits.push(toolkit);
    // The health read stopped early, possibly before it reached (all of) the billing window,
    // whatever order Composio lists logs in: read the billing window on its own.
    const billing = await readToolkitLogs(
      logs,
      toolkit,
      { fromMs: billingFrom, billingFrom, to },
      MAX_BILLING_LOG_PAGES_PER_TOOLKIT,
    );
    charged.push(...billing.charged);
    if (billing.truncated) billingTruncated.push(toolkit);
  }
  if (billingTruncated.length > 0) {
    const facts = { toolkits: billingTruncated.join(","), max_pages: MAX_BILLING_LOG_PAGES_PER_TOOLKIT };
    log.error("app usage billing read hit its page cap; some charged calls were not checked", facts);
    captureWorkerIssue("App usage billing read hit its page cap", facts);
  }
  const byKey = new Map<string, ComposioExecutionLog>();
  for (const entry of charged) byKey.set(connectorUsageIdempotencyKey(appCallOccurrenceId(entry.id)), entry);
  const billedBefore = await existingKeys(pool, [...byKey.keys()]);
  const missing = [...byKey.entries()].filter(([key]) => !billedBefore.has(key));

  // The list may not name each execution's session; the per-log record does.
  let lookups = 0;
  let lookupsSkipped = 0;
  for (const [key, entry] of missing) {
    if (entry.sessionId) continue;
    if (lookups >= MAX_SESSION_LOOKUPS) {
      lookupsSkipped += 1;
      continue;
    }
    lookups += 1;
    let detail: ComposioExecutionLog;
    try {
      detail = await logs.getExecution(entry.id);
    } catch (err) {
      // A log Composio no longer has stays unmappable (counted below); anything else ends the run for a retry.
      if (err instanceof ComposioError && err.status === 404) continue;
      throw err;
    }
    byKey.set(key, {
      ...entry,
      sessionId: detail.sessionId,
      userId: entry.userId ?? detail.userId,
      instantChargeUsd: entry.instantChargeUsd ?? detail.instantChargeUsd,
    });
  }
  const sessionIds = [...new Set(missing.map(([key]) => byKey.get(key)?.sessionId).filter((id): id is string => !!id))];
  // The payer, kept after the chat is deleted (then the row gets no chat link).
  const sessions = new Map<string, { agentSessionId: string | null; userId: string; teamId: string | null }>();
  if (sessionIds.length > 0) {
    const { rows } = await pool.query<{
      composio_session_id: string;
      agent_session_id: string | null;
      user_id: string;
      team_id: string | null;
    }>(
      `SELECT composio_session_id, agent_session_id, user_id, team_id FROM app_session_payers
        WHERE composio_session_id = ANY($1::text[])`,
      [sessionIds],
    );
    for (const row of rows) {
      sessions.set(row.composio_session_id, {
        agentSessionId: row.agent_session_id,
        userId: row.user_id,
        teamId: row.team_id,
      });
    }
  }
  // A named session with no payer: whose call is it? (`app-usage-ownership.ts`)
  const noPayerOwner = await loadNoPayerOwnership(
    pool,
    missing.flatMap(([key]) => {
      const entry = byKey.get(key);
      return entry?.sessionId && !sessions.has(entry.sessionId) ? [entry.userId] : [];
    }),
  );
  const kinds = new Map<string, ConnectKind>();
  if (toolkits.length > 0) {
    const { rows } = await pool.query<{ toolkit: string; connect_kind: string }>(
      `SELECT toolkit, connect_kind FROM app_catalog WHERE toolkit = ANY($1::text[])`,
      [toolkits],
    );
    for (const row of rows) if (isConnectKind(row.connect_kind)) kinds.set(row.toolkit, row.connect_kind);
  }

  const price = (entry: ComposioExecutionLog): { model: string; costUsd: number } | null => {
    const toolkit = entry.toolkit ?? "";
    const tool = entry.toolSlug ?? "unknown";
    if (entry.instant) {
      return {
        model: appInstantUsageModel(toolkit, tool),
        costUsd: appInstantCostUsd(entry.instantChargeUsd ?? 0, deps.surchargeUsd),
      };
    }
    const kind = kinds.get(toolkit);
    return kind ? { model: appCallUsageModel(toolkit, tool), costUsd: appCallCostUsd(kind, deps.surchargeUsd) } : null;
  };

  let composioCostUsd = 0;
  for (const entry of byKey.values()) composioCostUsd += price(entry)?.costUsd ?? 0;

  const counts = {
    backfilled: 0,
    backfilledInstant: 0,
    backfilledUsd: 0,
    unmappable: 0,
    unpriced: 0,
    instantCostMissing: 0,
    writeErrors: 0,
  };
  const unmappableSample: string[] = [];
  const noPayer = new NoPayerTally(SAMPLE_IDS);
  const unpricedSample: string[] = [];
  for (const [key] of missing) {
    const entry = byKey.get(key);
    if (!entry) continue;
    const chat = entry.sessionId ? sessions.get(entry.sessionId) : undefined;
    if (!chat) {
      counts.unmappable += 1;
      if (entry.sessionId) {
        noPayer.add(noPayerOwner(entry.userId), entry.sessionId, entry.id);
      } else if (unmappableSample.length < SAMPLE_IDS) {
        unmappableSample.push(entry.id);
      }
      continue;
    }
    const priced = price(entry);
    if (!priced) {
      counts.unpriced += 1;
      if (unpricedSample.length < SAMPLE_IDS) unpricedSample.push(entry.id);
      continue;
    }
    if (entry.instant && entry.instantChargeUsd === null) counts.instantCostMissing += 1;
    try {
      const written = await insertConnectorUsage(pool, {
        sessionId: chat.agentSessionId,
        userId: chat.userId,
        teamId: chat.teamId,
        model: priced.model,
        costUsd: priced.costUsd,
        idempotencyKey: key,
        rawUsageJson: {
          source: "composio_reconciliation",
          outcome: "completed",
          ...(entry.instant ? { instant_charge_usd: entry.instantChargeUsd } : {}),
        },
      });
      // A live write that landed since this run read the keys already billed it.
      if (!written) continue;
      counts.backfilled += 1;
      counts.backfilledUsd += priced.costUsd;
      if (entry.instant) counts.backfilledInstant += 1;
    } catch (err) {
      counts.writeErrors += 1;
      log.error("app usage backfill write failed", {
        log_id: entry.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  noPayer.report(log);
  const unknownSession = counts.unmappable - noPayer.foreign - noPayer.mayBeOurs;
  if (unknownSession > 0) {
    log.warn("app executions whose Composio session is unknown were not billed", {
      count: unknownSession,
      sample_log_ids: unmappableSample,
    });
  }
  if (counts.unpriced > 0) {
    log.error("app executions for apps outside our catalog were not billed", {
      count: counts.unpriced,
      sample_log_ids: unpricedSample,
    });
  }
  if (lookupsSkipped > 0) {
    const facts = { cap: MAX_SESSION_LOOKUPS, skipped: lookupsSkipped };
    log.error("app usage session lookups hit the per-run cap; the rest wait for the next run", facts);
    captureWorkerIssue("App usage session lookups hit the per-run cap", facts);
  }

  // Drift: what Composio metered for our own sessions in the window vs the executions we now hold
  // a row for. The meter covers the whole Composio project, so calls another environment made on
  // it are taken out; a call whose session is unknown stays in, since it may be ours.
  const billedAfter = await existingKeys(pool, [...byKey.keys()]);
  let recordedCostUsd = 0;
  for (const cost of billedAfter.values()) recordedCostUsd += Number.isFinite(cost) ? cost : 0;
  const metered = await logs.toolCallUsage({ fromMs: billingFrom, toMs: to, groupBy: "toolkit_slug" });
  const metaCalls = metered.groups.find((g) => g.key.toLowerCase() === COMPOSIO_META_TOOLKIT)?.total ?? 0;
  const composioCalls = Math.max(0, metered.total - metaCalls);
  const drift = driftRatio(Math.max(0, composioCalls - noPayer.foreign), billedAfter.size);
  const driftAlert = drift > APP_USAGE_DRIFT_ALERT_RATIO;
  if (driftAlert) {
    const facts = {
      composio_calls: composioCalls,
      billed_calls: billedAfter.size,
      drift_ratio: drift,
      unmappable: counts.unmappable,
      foreign_session_calls: noPayer.foreign,
      unpriced: counts.unpriced,
    };
    log.error("Composio app usage drift above 2%", facts);
    captureWorkerIssue("Composio app usage drift above 2%", facts);
  }

  const health = computeAppHealth(healthCounts);
  const failing = health.filter((row) => row.below_threshold);
  if (failing.length > 0) {
    const facts = { toolkits: failing.map((row) => row.toolkit).join(","), count: failing.length };
    log.warn("Verified apps below 90% success over 7 days", facts);
    captureWorkerIssue("Verified apps below 90% success over 7 days", facts, {
      apps: failing.map(({ toolkit, calls, success_rate }) => ({ toolkit, calls, success_rate })),
    });
  }

  const summary: AppUsageReconciliation = {
    ran_at: new Date(now).toISOString(),
    window: { from: new Date(billingFrom).toISOString(), to: new Date(to).toISOString() },
    health_window_days: APP_HEALTH_WINDOW_MS / (24 * HOUR_MS),
    charged_executions: byKey.size,
    already_billed: billedBefore.size,
    backfilled: counts.backfilled,
    backfilled_instant: counts.backfilledInstant,
    backfilled_usd: round6(counts.backfilledUsd),
    unmappable: counts.unmappable,
    foreign_session_calls: noPayer.foreign,
    unpriced: counts.unpriced,
    instant_cost_missing: counts.instantCostMissing,
    write_errors: counts.writeErrors,
    truncated_toolkits: truncatedToolkits,
    composio_calls: composioCalls,
    billed_calls: billedAfter.size,
    drift_ratio: drift,
    drift_alert: driftAlert,
    composio_cost_usd: round6(composioCostUsd),
    recorded_cost_usd: round6(recordedCostUsd),
    health: health.slice(0, HEALTH_ROWS_MAX),
  };
  await deps.redis
    .set(APP_USAGE_RECONCILIATION_KEY, JSON.stringify(summary), "EX", SNAPSHOT_TTL_SECONDS)
    .catch((err: unknown) =>
      log.warn("app usage reconciliation summary not stored", {
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  const { health: _health, ...line } = summary;
  log.info("app usage reconciliation", { ...line, truncated_toolkits: truncatedToolkits.join(",") });
  return summary;
}

/** The last run's summary for the admin page, or null when none ran in the last 8 days. */
export async function readAppUsageReconciliation(redis: Pick<Redis, "get">): Promise<AppUsageReconciliation | null> {
  const raw = await redis.get(APP_USAGE_RECONCILIATION_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AppUsageReconciliation;
  } catch (err) {
    // The daemon rewrites the key on its next run; until then the admin block shows no run.
    log.warn("stored app usage reconciliation is not valid JSON", {
      event: "app_usage_reconciliation_corrupt",
      error: err instanceof Error ? err.name : typeof err,
    });
    return null;
  }
}

export interface AppUsageReconcilerDaemon {
  start(): void;
  stop(): void;
}

export interface ReconcilerScheduler {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clear(handle: ReturnType<typeof setTimeout>): void;
}

const defaultScheduler: ReconcilerScheduler = {
  setTimeout(fn, ms) {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  setInterval(fn, ms) {
    const handle = setInterval(fn, ms);
    handle.unref?.();
    return handle;
  },
  clear(handle) {
    clearTimeout(handle);
    clearInterval(handle);
  },
};

/**
 * Runs the reconciliation shortly after start, then daily. Safe on every worker:
 * the run itself takes the advisory lock and skips when another holds it.
 */
export function createAppUsageReconcilerDaemon(
  run: () => Promise<AppUsageReconcileResult>,
  options: { scheduler?: ReconcilerScheduler; startupDelayMs?: number; intervalMs?: number } = {},
): AppUsageReconcilerDaemon {
  const scheduler = options.scheduler ?? defaultScheduler;
  const handles: Array<ReturnType<typeof setTimeout>> = [];
  const tick = () => {
    void run().catch((err: unknown) =>
      log.error("app usage reconciliation failed", { error: err instanceof Error ? err.message : String(err) }),
    );
  };
  return {
    start() {
      if (handles.length > 0) return;
      handles.push(scheduler.setTimeout(tick, options.startupDelayMs ?? APP_USAGE_RECONCILE_STARTUP_DELAY_MS));
      handles.push(scheduler.setInterval(tick, options.intervalMs ?? APP_USAGE_RECONCILE_INTERVAL_MS));
      log.info("started");
    },
    stop() {
      for (const handle of handles.splice(0)) scheduler.clear(handle);
    },
  };
}

/** The worker's daily reconciliation, or null when Composio is not configured (no key → no apps, nothing to reconcile). */
export function createConfiguredAppUsageReconciler(
  deps: { pool: PgPool; redis: Pick<Redis, "set"> },
  config: Partial<Pick<WorkerConfig, "composioApiKey" | "composioBaseUrl" | "composioCallSurchargeUsd">>,
): AppUsageReconcilerDaemon | null {
  if (!config.composioApiKey || !config.composioBaseUrl) return null;
  const logs = createComposioUsageLogs(
    createComposioTransport({ apiKey: config.composioApiKey, baseUrl: config.composioBaseUrl }),
  );
  return createAppUsageReconcilerDaemon(() =>
    reconcileAppUsage({
      pool: deps.pool,
      redis: deps.redis,
      logs,
      surchargeUsd: config.composioCallSurchargeUsd ?? 0,
    }),
  );
}
