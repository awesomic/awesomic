/**
 * Per-user usage drill-down: a single user's spend broken down by the tasks
 * (generations) they created, each task carrying its individual runs.
 *
 * Powers `GET /admin/usage/users/:userId`. Backed by `usage_records` whose
 * `user_id` is the task creator (copied from `tasks.created_by` at insert time),
 * so filtering `ur.user_id = $1` yields exactly that user's spend.
 *
 * SQL builders + row parsers + the pure `assembleUserUsageDetail` reducer live
 * here (mirrors team-profitability.ts / retention-cohorts.ts), so usage-store.ts
 * stays an orchestrator and the nesting logic is unit-testable without a DB.
 */

import {
  SANDBOX_PROXY_EXCESS_MODEL,
  SANDBOX_PROXY_MODEL_ENTRY_CAP,
  SANDBOX_PROXY_MODEL_OBSERVATIONS_KEY,
} from "@/sandbox/proxy/sandbox-usage-reconciler.ts";
import { buildWhereClause, type UsageWindowFilters } from "./usage-filters.ts";
import { usageTypeCostColumnsSql } from "./usage-type-buckets.ts";

// Single source of truth is the producer (the reconciler); these aliases keep
// the reporting module's public names stable for its consumers.
export const BROKER_EXCESS_MODEL = SANDBOX_PROXY_EXCESS_MODEL;
export const BROKER_MODEL_OBSERVATIONS_KEY = SANDBOX_PROXY_MODEL_OBSERVATIONS_KEY;
export const BROKER_MODEL_ENTRY_CAP = SANDBOX_PROXY_MODEL_ENTRY_CAP;
const BROKER_RAW_JSON_MAX_BYTES = 64 * 1024;
/** Newest-first page size for the broker drill-down; excess rows accrue one per
 * session-window, so hundreds per user per month are possible. */
export const BROKER_RECORDS_LIMIT = 500;

const ATTACHMENT_COUNT_SQL = "COUNT(DISTINCT COALESCE(ur.run_id::text, ur.session_id::text))";

// ── Raw rows (Postgres returns numerics as strings) ─────────────────────────

export interface UserIdentityRow {
  id: string;
  email: string;
  name: string | null;
}

export interface UserUsageTotalsRow {
  total_input_tokens: string;
  total_output_tokens: string;
  total_cost_usd: string;
  total_records: string;
  run_count: string;
  token_cost_usd: string;
  image_gen_cost_usd: string;
  video_gen_cost_usd: string;
  connector_usage_cost_usd: string;
  other_cost_usd: string;
}

export interface UserUsageTaskRow {
  task_id: string;
  task_title: string | null;
  status: string | null;
  total_input_tokens: string;
  total_output_tokens: string;
  total_cost_usd: string;
  total_records: string;
  run_count: string;
  token_cost_usd: string;
  image_gen_cost_usd: string;
  video_gen_cost_usd: string;
  connector_usage_cost_usd: string;
  other_cost_usd: string;
  // The pg driver returns timestamptz as a JS Date, not a string.
  last_activity_at: string | Date;
}

export interface UserUsageRunRow {
  task_id: string | null;
  run_id: string | null;
  session_id: string | null;
  total_input_tokens: string;
  total_output_tokens: string;
  total_cost_usd: string;
  total_records: string;
  recorded_at: string | Date;
}

// ── Parsed output (snake_case wire shape; client converts to camelCase) ──────

export interface UserUsageRunDetail {
  run_id: string | null;
  session_id: string | null;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_usd: number;
  total_records: number;
  recorded_at: string;
}

export interface UserUsageTaskDetail {
  task_id: string;
  task_title: string | null;
  status: string | null;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_usd: number;
  total_records: number;
  run_count: number;
  token_cost_usd: number;
  image_gen_cost_usd: number;
  video_gen_cost_usd: number;
  /** Connected-app usage (`connector_usage`), shown as "Apps". */
  connector_usage_cost_usd: number;
  other_cost_usd: number;
  last_activity_at: string;
  runs: UserUsageRunDetail[];
}

export interface UserUsageDetail {
  user_id: string;
  email: string;
  name: string | null;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_usd: number;
  total_records: number;
  run_count: number;
  task_count: number;
  token_cost_usd: number;
  image_gen_cost_usd: number;
  video_gen_cost_usd: number;
  /** Connected-app usage (`connector_usage`), shown as "Apps". */
  connector_usage_cost_usd: number;
  other_cost_usd: number;
  /** Spend on runs whose task no longer resolves (deleted task). Standalone
   * Other usage is classified separately and excluded from this gap. */
  unattributed_cost_usd: number;
  tasks: UserUsageTaskDetail[];
}

export interface BrokerModelObservationDetail {
  provider: string;
  model: string;
  rows: number;
  observed_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
}

export interface BrokerUsageDetail {
  usage_record_id: string;
  billed_cost_usd: number;
  label: string;
  approximate: boolean;
  entries: BrokerModelObservationDetail[];
  overflow: { rows: number; observed_usd: number } | null;
}

export interface BrokerUsageRecordRow {
  usage_record_id: string;
  billed_cost_usd: string;
  recorded_at?: string | Date;
  raw_usage_json: unknown;
}

export interface HistoricalBrokerUsageRow {
  usage_record_id: string;
  provider: string;
  model: string;
  rows: string;
  observed_usd: string;
  input_tokens: string;
  output_tokens: string;
  cache_creation_input_tokens: string;
  cache_read_input_tokens: string;
}

// ── SQL builders ────────────────────────────────────────────────────────────

/** `WHERE ur.user_id = $1 [AND <window>]` plus positional params (`$1` = userId). */
function buildUserUsageWhere(userId: string, filters: UsageWindowFilters): { where: string; params: unknown[] } {
  const { clause, params } = buildWhereClause(filters, 1);
  const window = clause.replace(/^WHERE\s+/, "");
  const where = window ? `WHERE ur.user_id = $1 AND ${window}` : "WHERE ur.user_id = $1";
  return { where, params: [userId, ...params] };
}

/** User identity is looked up from `users` directly (no window) so a user with
 * zero spend in the selected range still resolves to a page instead of a 404. */
export function buildUserIdentitySql(userId: string): { sql: string; params: unknown[] } {
  return { sql: "SELECT id, email, name FROM users WHERE id = $1", params: [userId] };
}

export function buildUserUsageTotalsSql(
  userId: string,
  filters: UsageWindowFilters,
): { sql: string; params: unknown[] } {
  const { where, params } = buildUserUsageWhere(userId, filters);
  const sql = `SELECT
      COALESCE(SUM(ur.input_tokens), 0) AS total_input_tokens,
      COALESCE(SUM(ur.output_tokens), 0) AS total_output_tokens,
      COALESCE(SUM(ur.cost_usd), 0) AS total_cost_usd,
      COUNT(*) AS total_records,
      ${ATTACHMENT_COUNT_SQL} AS run_count,
      ${usageTypeCostColumnsSql("ur.cost_usd")}
    FROM usage_records ur
    ${where}`;
  return { sql, params };
}

export function buildUserUsageTasksSql(
  userId: string,
  filters: UsageWindowFilters,
): { sql: string; params: unknown[] } {
  const { where, params } = buildUserUsageWhere(userId, filters);
  const sql = `SELECT
      t.id AS task_id,
      t.title AS task_title,
      t.status AS status,
      COALESCE(SUM(ur.input_tokens), 0) AS total_input_tokens,
      COALESCE(SUM(ur.output_tokens), 0) AS total_output_tokens,
      COALESCE(SUM(ur.cost_usd), 0) AS total_cost_usd,
      COUNT(*) AS total_records,
      ${ATTACHMENT_COUNT_SQL} AS run_count,
      ${usageTypeCostColumnsSql("ur.cost_usd")},
      MAX(ur.recorded_at) AS last_activity_at
    FROM usage_records ur
    LEFT JOIN runs r ON ur.run_id = r.id
    LEFT JOIN agent_sessions s ON ur.session_id = s.id
    JOIN tasks t ON t.id = COALESCE(r.task_id, s.task_id)
    ${where}
    GROUP BY t.id, t.title, t.status
    ORDER BY total_cost_usd DESC`;
  return { sql, params };
}

export function buildUserUsageRunsSql(userId: string, filters: UsageWindowFilters): { sql: string; params: unknown[] } {
  const { where, params } = buildUserUsageWhere(userId, filters);
  const sql = `SELECT
      COALESCE(r.task_id, s.task_id) AS task_id,
      ur.run_id AS run_id,
      ur.session_id AS session_id,
      COALESCE(SUM(ur.input_tokens), 0) AS total_input_tokens,
      COALESCE(SUM(ur.output_tokens), 0) AS total_output_tokens,
      COALESCE(SUM(ur.cost_usd), 0) AS total_cost_usd,
      COUNT(*) AS total_records,
      MAX(ur.recorded_at) AS recorded_at
    FROM usage_records ur
    LEFT JOIN runs r ON ur.run_id = r.id
    LEFT JOIN agent_sessions s ON ur.session_id = s.id
    JOIN tasks t ON t.id = COALESCE(r.task_id, s.task_id)
    ${where}
    GROUP BY COALESCE(r.task_id, s.task_id), ur.run_id, ur.session_id
    ORDER BY total_cost_usd DESC`;
  return { sql, params };
}

/** First leg of the broker drill-down. Aggregate queries intentionally do not
 * carry record ids/raw JSON; this batched query is the separate detail path. */
export interface BrokerRecordsCursor {
  recorded_at: string;
  id: string;
}

export function buildBrokerUsageRecordsSql(
  userId: string,
  filters: UsageWindowFilters,
  cursor?: BrokerRecordsCursor | null,
): { sql: string; params: unknown[] } {
  const { where, params } = buildUserUsageWhere(userId, filters);
  const all = [...params, BROKER_EXCESS_MODEL];
  const modelParam = all.length;
  let keyset = "";
  if (cursor) {
    keyset = ` AND (ur.recorded_at, ur.id) < ($${all.length + 1}, $${all.length + 2})`;
    all.push(cursor.recorded_at, cursor.id);
  }
  // LIMIT + 1: the extra row only signals has_more and is never returned.
  return {
    sql: `SELECT ur.id AS usage_record_id, ur.cost_usd AS billed_cost_usd, ur.recorded_at, ur.raw_usage_json
      FROM usage_records ur
      ${where} AND ur.model = $${modelParam}${keyset}
      ORDER BY ur.recorded_at DESC, ur.id DESC
      LIMIT ${BROKER_RECORDS_LIMIT + 1}`,
    params: all,
  };
}

/** Opaque wire cursor: base64url of `recorded_at|id`. */
export function encodeBrokerRecordsCursor(cursor: BrokerRecordsCursor): string {
  return Buffer.from(`${cursor.recorded_at}|${cursor.id}`, "utf8").toString("base64url");
}

export function decodeBrokerRecordsCursor(raw: string | null): BrokerRecordsCursor | null {
  if (!raw) return null;
  try {
    const text = Buffer.from(raw, "base64url").toString("utf8");
    const split = text.lastIndexOf("|");
    if (split <= 0) return null;
    const recorded_at = text.slice(0, split);
    const id = text.slice(split + 1);
    if (Number.isNaN(Date.parse(recorded_at)) || !/^[0-9a-f-]{36}$/i.test(id)) return null;
    return { recorded_at, id };
  } catch {
    return null;
  }
}

/** Historical broker rows are reconstructed in one pre-aggregated query. */
export function buildHistoricalBrokerUsageSql(recordIds: string[]): { sql: string; params: unknown[] } {
  return {
    sql: `SELECT billed_usage_record_id AS usage_record_id,
        provider, model,
        COUNT(*) AS rows,
        COALESCE(SUM(COALESCE(provider_cost_usd, cost_usd)), 0) AS observed_usd,
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens,
        COALESCE(SUM(cache_creation_input_tokens), 0) AS cache_creation_input_tokens,
        COALESCE(SUM(cache_read_input_tokens), 0) AS cache_read_input_tokens
      FROM sandbox_llm_usage
      WHERE billed_usage_record_id = ANY($1::uuid[])
      GROUP BY billed_usage_record_id, provider, model
      ORDER BY billed_usage_record_id, provider, model`,
    params: [recordIds],
  };
}

function parseBrokerObservations(raw: unknown): {
  entries: BrokerModelObservationDetail[];
  overflow: { rows: number; observed_usd: number } | null;
  top_observed_model: string;
} | null {
  if (typeof raw === "string") {
    if (raw.length > BROKER_RAW_JSON_MAX_BYTES) return null;
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  // Defense-in-depth: the driver usually hands JSONB over pre-parsed, skipping
  // the string-length guard above; re-measure the object form the same way.
  try {
    if (JSON.stringify(raw).length > BROKER_RAW_JSON_MAX_BYTES) return null;
  } catch {
    return null;
  }
  const value = (raw as Record<string, unknown>)[BROKER_MODEL_OBSERVATIONS_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const payload = value as Record<string, unknown>;
  if (
    !Array.isArray(payload.entries) ||
    payload.entries.length > BROKER_MODEL_ENTRY_CAP ||
    typeof payload.top_observed_model !== "string"
  )
    return null;
  const entries: BrokerModelObservationDetail[] = [];
  for (const candidate of payload.entries) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const row = candidate as Record<string, unknown>;
    if (typeof row.provider !== "string" || typeof row.model !== "string") return null;
    const numbers = [
      "rows",
      "observed_usd",
      "input_tokens",
      "output_tokens",
      "cache_creation_input_tokens",
      "cache_read_input_tokens",
    ];
    if (numbers.some((key) => typeof row[key] !== "number" || !Number.isFinite(row[key] as number))) return null;
    entries.push(row as unknown as BrokerModelObservationDetail);
  }
  const overflow = payload.overflow === null ? null : payload.overflow;
  if (
    overflow !== null &&
    (!overflow ||
      typeof overflow !== "object" ||
      typeof (overflow as Record<string, unknown>).rows !== "number" ||
      typeof (overflow as Record<string, unknown>).observed_usd !== "number" ||
      !Number.isFinite((overflow as Record<string, unknown>).rows as number) ||
      !Number.isFinite((overflow as Record<string, unknown>).observed_usd as number))
  )
    return null;
  return {
    entries,
    overflow: overflow as { rows: number; observed_usd: number } | null,
    top_observed_model: payload.top_observed_model,
  };
}

/**
 * Does this row carry its own broker observations?
 *
 * Callers use it to decide which rows still need the `sandbox_llm_usage`
 * lookup. It deliberately mirrors only the presence check — the full
 * validation stays in `parseBrokerObservations`, which remains the one place
 * that decides whether a payload is trustworthy.
 */
export function hasBrokerObservations(raw: unknown): boolean {
  return parseBrokerObservations(raw) !== null;
}

export function assembleBrokerUsageDetails(
  records: BrokerUsageRecordRow[],
  historicalRows: HistoricalBrokerUsageRow[],
): BrokerUsageDetail[] {
  const historical = new Map<string, BrokerModelObservationDetail[]>();
  for (const row of historicalRows) {
    const list = historical.get(row.usage_record_id) ?? [];
    list.push({
      provider: row.provider,
      model: row.model,
      rows: parseInt(row.rows, 10),
      observed_usd: parseFloat(row.observed_usd),
      input_tokens: parseInt(row.input_tokens, 10),
      output_tokens: parseInt(row.output_tokens, 10),
      cache_creation_input_tokens: parseInt(row.cache_creation_input_tokens, 10),
      cache_read_input_tokens: parseInt(row.cache_read_input_tokens, 10),
    });
    historical.set(row.usage_record_id, list);
  }
  return records.map((record) => {
    const parsed = parseBrokerObservations(record.raw_usage_json);
    if (parsed) {
      return {
        usage_record_id: record.usage_record_id,
        billed_cost_usd: parseFloat(record.billed_cost_usd),
        label: `Broker-billed (thin) · top observed: ${parsed.top_observed_model}`,
        approximate: false,
        entries: parsed.entries,
        overflow: parsed.overflow,
      };
    }
    const entries = historical.get(record.usage_record_id) ?? [];
    return {
      usage_record_id: record.usage_record_id,
      billed_cost_usd: parseFloat(record.billed_cost_usd),
      label: "Broker-billed (thin)",
      approximate: entries.length > 0,
      entries,
      overflow: null,
    };
  });
}

// ── Pure assembly ───────────────────────────────────────────────────────────

/** Emit a real ISO timestamp on the wire. The pg driver returns timestamptz as
 * a JS Date; `String(date)` would yield `"Fri Jun 19 2026 ..."` (no year once the
 * UI slices the first 10 chars), so normalize Date -> ISO and pass strings through. */
function toIsoDate(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

/**
 * Fold the totals / per-task / per-run query results into the nested response.
 * Runs attach to their task by `task_id`; runs whose task did not resolve
 * (deleted task) are dropped from the tree but remain in the user total, so
 * their cost surfaces as `unattributed_cost_usd`.
 */
export function assembleUserUsageDetail(
  identity: UserIdentityRow,
  totals: UserUsageTotalsRow,
  taskRows: UserUsageTaskRow[],
  runRows: UserUsageRunRow[],
): UserUsageDetail {
  const runsByTask = new Map<string, UserUsageRunDetail[]>();
  for (const row of runRows) {
    if (!row.task_id) continue;
    const list = runsByTask.get(row.task_id) ?? [];
    list.push({
      run_id: row.run_id,
      session_id: row.session_id,
      total_input_tokens: parseInt(row.total_input_tokens, 10),
      total_output_tokens: parseInt(row.total_output_tokens, 10),
      total_cost_usd: parseFloat(row.total_cost_usd),
      total_records: parseInt(row.total_records, 10),
      recorded_at: toIsoDate(row.recorded_at),
    });
    runsByTask.set(row.task_id, list);
  }

  const tasks: UserUsageTaskDetail[] = taskRows.map((t) => ({
    task_id: t.task_id,
    task_title: t.task_title,
    status: t.status,
    total_input_tokens: parseInt(t.total_input_tokens, 10),
    total_output_tokens: parseInt(t.total_output_tokens, 10),
    total_cost_usd: parseFloat(t.total_cost_usd),
    total_records: parseInt(t.total_records, 10),
    run_count: parseInt(t.run_count, 10),
    token_cost_usd: parseFloat(t.token_cost_usd),
    image_gen_cost_usd: parseFloat(t.image_gen_cost_usd),
    video_gen_cost_usd: parseFloat(t.video_gen_cost_usd),
    connector_usage_cost_usd: parseFloat(t.connector_usage_cost_usd),
    other_cost_usd: parseFloat(t.other_cost_usd),
    last_activity_at: toIsoDate(t.last_activity_at),
    runs: (runsByTask.get(t.task_id) ?? []).slice().sort((a, b) => b.total_cost_usd - a.total_cost_usd),
  }));

  const totalCost = parseFloat(totals.total_cost_usd);
  const tasksCost = tasks.reduce((sum, t) => sum + t.total_cost_usd, 0);
  const totalOtherCost = parseFloat(totals.other_cost_usd);
  const taskOtherCost = tasks.reduce((sum, t) => sum + t.other_cost_usd, 0);
  const standaloneOtherCost = Math.max(0, totalOtherCost - taskOtherCost);
  const unattributed = totalCost - tasksCost - standaloneOtherCost;

  return {
    user_id: identity.id,
    email: identity.email,
    name: identity.name,
    total_input_tokens: parseInt(totals.total_input_tokens, 10),
    total_output_tokens: parseInt(totals.total_output_tokens, 10),
    total_cost_usd: totalCost,
    total_records: parseInt(totals.total_records, 10),
    run_count: parseInt(totals.run_count, 10),
    task_count: tasks.length,
    token_cost_usd: parseFloat(totals.token_cost_usd),
    image_gen_cost_usd: parseFloat(totals.image_gen_cost_usd),
    video_gen_cost_usd: parseFloat(totals.video_gen_cost_usd),
    connector_usage_cost_usd: parseFloat(totals.connector_usage_cost_usd),
    other_cost_usd: totalOtherCost,
    // Clamp sub-cent float drift from the SUM-vs-SUM subtraction to zero.
    unattributed_cost_usd: unattributed > 0.0001 ? unattributed : 0,
    tasks,
  };
}
