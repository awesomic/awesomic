import { createHash, randomBytes } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { type ResolvedRates, resolveRates } from "@/monitoring/pricing-table.ts";
import { isValidTimezone } from "@/scheduling/recurrence.ts";
import {
  buildMemoryRefreshRequest,
  decodeMemoryRefreshCursor,
  encodeMemoryRefreshCursor,
  MEMORY_REFRESH_MODEL,
  MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS,
  MEMORY_REFRESH_PROVIDER,
  type MemoryRefreshCandidate,
  type MemoryRefreshRoute,
  type MemoryRefreshSnapshotItem,
  type MemoryRefreshSourceMessage,
  parseMemoryRefreshOutput,
} from "./memory-refresh-request.ts";
import { MEMORY_LIMIT_BYTES, MEMORY_LIMIT_TOKENS, type MemoryItem, memoryAdmission } from "./memory-service.ts";

export { MEMORY_REFRESH_MODEL, MEMORY_REFRESH_PROVIDER } from "./memory-refresh-request.ts";
export const MEMORY_REFRESH_PER_RUN_CAP_USD = 0.01;
export const MEMORY_REFRESH_MONTHLY_CAP_USD = 0.2;

export interface MemoryRefreshSettings {
  enabled: boolean;
  timezone: string;
  window_start_minute: number;
  provider: typeof MEMORY_REFRESH_PROVIDER;
  model: typeof MEMORY_REFRESH_MODEL;
  monthly_cap_usd: number;
  per_run_cap_usd: number;
  consecutive_failures: number;
  paused_reason: string | null;
  last_status: string | null;
  last_started_at: string | null;
  last_finished_at: string | null;
}

export interface MemoryRefreshDistillationResult {
  output: unknown;
  /** Route accepted by the pinned provider invocation; not provider-resolved telemetry. */
  acceptedProvider: string;
  acceptedModel: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

/** Provider failure with a complete, bounded usage snapshot for conservative settlement. */
export class MemoryRefreshDistillationError extends Error {
  override readonly name = "MemoryRefreshDistillationError";

  constructor(
    message: string,
    readonly observedResult: MemoryRefreshDistillationResult,
  ) {
    super(message);
  }
}

const enforcedMemoryRefreshInvocation = Symbol("enforcedMemoryRefreshInvocation");

interface EnforcedMemoryRefreshInvocation {
  readonly state: "enforced";
  readonly [enforcedMemoryRefreshInvocation]: true;
}

export interface MemoryRefreshDistiller {
  readonly route: MemoryRefreshRoute;
  readonly invocation:
    | EnforcedMemoryRefreshInvocation
    | { state: "unavailable"; errorCode: "memory_refresh_invocation_bound_unavailable" };
  distill(input: {
    request: string;
    provider: typeof MEMORY_REFRESH_PROVIDER;
    model: typeof MEMORY_REFRESH_MODEL;
    maxCostUsd: number;
    maxOutputTokens: number;
    refreshRunId: string;
    refreshAttemptId: string;
    abortSignal: AbortSignal;
  }): Promise<MemoryRefreshDistillationResult>;
}

/** Production-only constructor: callers cannot forge the private invocation proof. */
export function createEnforcedMemoryRefreshDistiller(
  distiller: Omit<MemoryRefreshDistiller, "invocation">,
): MemoryRefreshDistiller {
  return {
    ...distiller,
    invocation: { state: "enforced", [enforcedMemoryRefreshInvocation]: true },
  };
}

/** Test-only seam for exercising post-provider accounting without a live provider. */
export function createTestOnlyEnforcedMemoryRefreshDistiller(
  distiller: Omit<MemoryRefreshDistiller, "invocation">,
): MemoryRefreshDistiller {
  return createEnforcedMemoryRefreshDistiller(distiller);
}

function hasEnforcedMemoryRefreshInvocation(invocation: unknown): boolean {
  if (!invocation || typeof invocation !== "object") return false;
  return (invocation as Record<PropertyKey, unknown>)[enforcedMemoryRefreshInvocation] === true;
}

interface RefreshStateRow {
  revision: string | number;
  source_cursor: string | null;
  activation_cursor: string | null;
}

interface RefreshSettingsRow
  extends Omit<MemoryRefreshSettings, "provider" | "model" | "monthly_cap_usd" | "per_run_cap_usd"> {
  user_id: string;
  provider: string;
  model: string;
  monthly_cap_usd: number | string;
  per_run_cap_usd: number | string;
  timezone_initialized_at: string | null;
}

interface ReservedDailyMemory extends MemoryRefreshSnapshotItem {
  memoryId: string;
}

interface RefreshReservation {
  id: string;
  attemptId: string;
  userId: string;
  localDate: string;
  baseRevision: number;
  baseCursor: string | null;
  selected: MemoryRefreshSourceMessage[];
  reservedDailyMemory: ReservedDailyMemory[];
  request: string;
  reservedCostUsd: number;
  estimatedProviderTokens: number;
}

const MEMORY_REFRESH_LEASE_MINUTES = 30;
const MEMORY_REFRESH_LEASE_RENEWAL_MS = 5 * 60_000;
export const MEMORY_REFRESH_CLEANUP_FAILED = "memory_refresh_cleanup_failed";

interface RefreshSettlement {
  consumedCostUsd: number;
  releasedCostUsd: number;
  acceptedProvider: string | null;
  acceptedModel: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
}

function localDateAt(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const value = (kind: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === kind)?.value ?? "";
  return `${value("year")}-${value("month")}-${value("day")}`;
}

function localMinuteAt(now: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const value = (kind: "hour" | "minute") => Number(parts.find((part) => part.type === kind)?.value ?? 0);
  return value("hour") * 60 + value("minute");
}

function digest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function reserveDailyMemory(rows: readonly MemoryItem[]): ReservedDailyMemory[] {
  const handles = new Set<string>();
  return rows.map((item) => {
    let handle = "";
    do {
      handle = randomBytes(32).toString("base64url");
    } while (handles.has(handle));
    handles.add(handle);
    return {
      handle,
      memoryId: item.id,
      category: item.category,
      content: item.content,
      revision: Number(item.revision ?? 1),
    };
  });
}

function safeErrorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : "memory_refresh_failed";
  return /^[a-z0-9_]{1,80}$/.test(code) ? code : "memory_refresh_failed";
}

function roundCostUp(value: number): number {
  return Math.ceil(value * 1_000_000) / 1_000_000;
}

function roundCost(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function reservationCostUsd(
  route: MemoryRefreshRoute,
  inputTokens: number,
  pricingResolver: (model: string) => ResolvedRates,
): number {
  if (route.provider !== MEMORY_REFRESH_PROVIDER || route.model !== MEMORY_REFRESH_MODEL) {
    throw new Error("memory_refresh_route_mismatch");
  }
  const resolved = pricingResolver(route.model);
  const { inputPerMTok, outputPerMTok } = resolved.rates;
  const cacheReadPerMTok = resolved.rates.cachedInputPerMTok ?? inputPerMTok * 0.1;
  const cacheWritePerMTok = resolved.rates.cacheWriteInputPerMTok ?? inputPerMTok * 1.25;
  if (
    resolved.matched !== "exact" ||
    !Number.isFinite(inputPerMTok) ||
    inputPerMTok <= 0 ||
    !Number.isFinite(outputPerMTok) ||
    outputPerMTok <= 0 ||
    !Number.isFinite(cacheReadPerMTok) ||
    cacheReadPerMTok < 0 ||
    !Number.isFinite(cacheWritePerMTok) ||
    cacheWritePerMTok < 0
  ) {
    throw new Error("memory_refresh_pricing_unavailable");
  }
  const worstCaseInputRate = Math.max(inputPerMTok, cacheReadPerMTok, cacheWritePerMTok);
  return roundCostUp(
    (inputTokens * worstCaseInputRate + MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS * outputPerMTok) / 1_000_000,
  );
}

function validatedSettlement(
  reservation: RefreshReservation,
  result: MemoryRefreshDistillationResult | undefined,
): RefreshSettlement {
  // If the provider cannot prove usage, charge the full reservation. Releasing
  // unknown spend would make the monthly cap optimistic after a failed call.
  if (
    !result ||
    !Number.isFinite(result.costUsd) ||
    result.costUsd < 0 ||
    !Number.isInteger(result.inputTokens) ||
    result.inputTokens < 0 ||
    !Number.isInteger(result.outputTokens) ||
    result.outputTokens < 0 ||
    typeof result.acceptedProvider !== "string" ||
    !result.acceptedProvider ||
    typeof result.acceptedModel !== "string" ||
    !result.acceptedModel ||
    result.acceptedProvider !== MEMORY_REFRESH_PROVIDER ||
    result.acceptedModel !== MEMORY_REFRESH_MODEL
  ) {
    return {
      consumedCostUsd: reservation.reservedCostUsd,
      releasedCostUsd: 0,
      acceptedProvider: null,
      acceptedModel: null,
      inputTokens: null,
      outputTokens: null,
    };
  }
  const consumedCostUsd = roundCost(result.costUsd);
  if (
    result.inputTokens > reservation.estimatedProviderTokens ||
    result.outputTokens > MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS ||
    consumedCostUsd > reservation.reservedCostUsd
  ) {
    return {
      consumedCostUsd: Math.max(reservation.reservedCostUsd, consumedCostUsd),
      releasedCostUsd: 0,
      acceptedProvider: result.acceptedProvider,
      acceptedModel: result.acceptedModel,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
    };
  }
  return {
    consumedCostUsd,
    releasedCostUsd: roundCost(Math.max(0, reservation.reservedCostUsd - consumedCostUsd)),
    acceptedProvider: result.acceptedProvider,
    acceptedModel: result.acceptedModel,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
  };
}

function settingsFromRow(row: RefreshSettingsRow): MemoryRefreshSettings {
  return {
    enabled: row.enabled,
    timezone: row.timezone,
    window_start_minute: row.window_start_minute,
    provider: MEMORY_REFRESH_PROVIDER,
    model: MEMORY_REFRESH_MODEL,
    monthly_cap_usd: Number(row.monthly_cap_usd),
    per_run_cap_usd: Number(row.per_run_cap_usd),
    consecutive_failures: row.consecutive_failures,
    paused_reason: row.paused_reason,
    last_status: row.last_status,
    last_started_at: row.last_started_at,
    last_finished_at: row.last_finished_at,
  };
}

export function createMemoryRefreshService(
  pool: PgPool,
  options: {
    distiller?: MemoryRefreshDistiller;
    now?: () => Date;
    pricingResolver?: (model: string) => ResolvedRates;
  } = {},
) {
  const now = options.now ?? (() => new Date());
  const pricingResolver = options.pricingResolver ?? resolveRates;
  const distiller = options.distiller;

  async function ensureSettingsRow(userId: string): Promise<void> {
    await pool.query(
      `WITH inserted_state AS (
         INSERT INTO personal_memory_state (user_id, revision) VALUES ($1, 0)
         ON CONFLICT (user_id) DO NOTHING
       )
       INSERT INTO personal_memory_refresh_settings (user_id) VALUES ($1)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId],
    );
  }

  async function getSettings(userId: string): Promise<MemoryRefreshSettings> {
    await ensureSettingsRow(userId);
    const result = await pool.query<RefreshSettingsRow>(
      `SELECT user_id, enabled, timezone, window_start_minute, provider, model,
              monthly_cap_usd, per_run_cap_usd, consecutive_failures, paused_reason,
              last_status, last_started_at, last_finished_at
         FROM personal_memory_refresh_settings WHERE user_id = $1`,
      [userId],
    );
    const settings = result.rows[0];
    if (!settings) throw new Error("memory_refresh_settings_not_found");
    return settingsFromRow(settings);
  }

  async function updateSettings(
    userId: string,
    patch: { enabled?: boolean; timezone?: string; window_start_minute?: number },
  ): Promise<MemoryRefreshSettings> {
    if (!Object.keys(patch).length) throw new Error("memory_refresh_settings_patch_empty");
    if (patch.timezone !== undefined && !isValidTimezone(patch.timezone))
      throw new Error("memory_refresh_timezone_invalid");
    if (
      patch.window_start_minute !== undefined &&
      (!Number.isInteger(patch.window_start_minute) ||
        patch.window_start_minute < 0 ||
        patch.window_start_minute > 1439)
    ) {
      throw new Error("memory_refresh_window_invalid");
    }
    await ensureSettingsRow(userId);
    const result = await pool.query<RefreshSettingsRow>(
      `UPDATE personal_memory_refresh_settings
          SET enabled = COALESCE($2, enabled),
              timezone = COALESCE($3, timezone),
              timezone_initialized_at = CASE WHEN $3::text IS NOT NULL THEN NOW() ELSE timezone_initialized_at END,
              window_start_minute = COALESCE($4, window_start_minute),
              consecutive_failures = CASE WHEN $2::boolean IS TRUE THEN 0 ELSE consecutive_failures END,
              paused_reason = CASE WHEN $2::boolean IS TRUE THEN NULL ELSE paused_reason END,
              updated_at = NOW()
        WHERE user_id = $1
        RETURNING user_id, enabled, timezone, window_start_minute, provider, model,
                  monthly_cap_usd, per_run_cap_usd, consecutive_failures, paused_reason,
                  last_status, last_started_at, last_finished_at`,
      [userId, patch.enabled ?? null, patch.timezone ?? null, patch.window_start_minute ?? null],
    );
    const settings = result.rows[0];
    if (!settings) throw new Error("memory_refresh_settings_not_found");
    return settingsFromRow(settings);
  }

  async function dueUserIds(limit = 20): Promise<string[]> {
    const result = await pool.query<{ user_id: string }>(
      `SELECT settings.user_id FROM personal_memory_refresh_settings settings
        WHERE settings.enabled = TRUE AND settings.paused_reason IS NULL
          AND settings.timezone_initialized_at IS NOT NULL
          AND (
            EXTRACT(HOUR FROM NOW() AT TIME ZONE settings.timezone)::integer * 60
            + EXTRACT(MINUTE FROM NOW() AT TIME ZONE settings.timezone)::integer
          ) >= settings.window_start_minute
          AND NOT EXISTS (
            SELECT 1 FROM personal_memory_refresh_runs run
             WHERE run.user_id = settings.user_id
               AND run.local_date = (NOW() AT TIME ZONE settings.timezone)::date
          )
        ORDER BY COALESCE(settings.last_started_at, settings.created_at), settings.user_id
        LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => row.user_id);
  }

  async function reserve(userId: string): Promise<RefreshReservation | null> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const claimed = await client.query<RefreshSettingsRow & RefreshStateRow>(
        `SELECT settings.*, state.revision, state.source_cursor, state.activation_cursor
           FROM personal_memory_refresh_settings settings
           JOIN personal_memory_state state ON state.user_id = settings.user_id
          WHERE settings.user_id = $1 AND settings.enabled = TRUE AND settings.paused_reason IS NULL
          FOR UPDATE OF settings, state SKIP LOCKED`,
        [userId],
      );
      const row = claimed.rows[0];
      if (!row?.timezone_initialized_at || !isValidTimezone(row.timezone)) {
        await client.query("ROLLBACK");
        return null;
      }
      const instant = now();
      if (localMinuteAt(instant, row.timezone) < row.window_start_minute) {
        await client.query("ROLLBACK");
        return null;
      }
      const localDate = localDateAt(instant, row.timezone);
      const existing = await client.query<{ id: string }>(
        "SELECT id FROM personal_memory_refresh_runs WHERE user_id = $1 AND local_date = $2",
        [userId, localDate],
      );
      if (existing.rows[0]) {
        await client.query("ROLLBACK");
        return null;
      }
      const requestedRoute = { provider: row.provider, model: row.model };
      const executionRoute = distiller?.route;
      if (
        !executionRoute ||
        executionRoute.provider !== requestedRoute.provider ||
        executionRoute.model !== requestedRoute.model ||
        requestedRoute.provider !== MEMORY_REFRESH_PROVIDER ||
        requestedRoute.model !== MEMORY_REFRESH_MODEL
      ) {
        await client.query(
          `INSERT INTO personal_memory_refresh_runs
             (user_id,local_date,base_revision,requested_provider,requested_model,reserved_cost_usd,
              consumed_cost_usd,released_cost_usd,status,error_code,finished_at)
           VALUES ($1,$2,$3,$4,$5,0,0,0,'budget_blocked','memory_refresh_route_mismatch',NOW())`,
          [userId, localDate, Number(row.revision), requestedRoute.provider, requestedRoute.model],
        );
        await client.query(
          "UPDATE personal_memory_refresh_settings SET last_status='budget_blocked',last_started_at=NOW(),last_finished_at=NOW(),updated_at=NOW() WHERE user_id=$1",
          [userId],
        );
        await client.query("COMMIT");
        return null;
      }
      if (!hasEnforcedMemoryRefreshInvocation(distiller.invocation)) {
        const errorCode =
          distiller.invocation.state === "unavailable"
            ? distiller.invocation.errorCode
            : "memory_refresh_invocation_bound_unavailable";
        await client.query(
          `INSERT INTO personal_memory_refresh_runs
             (user_id,local_date,base_revision,requested_provider,requested_model,reserved_cost_usd,
              consumed_cost_usd,released_cost_usd,status,error_code,finished_at)
           VALUES ($1,$2,$3,$4,$5,0,0,0,'budget_blocked',$6,NOW())`,
          [userId, localDate, Number(row.revision), requestedRoute.provider, requestedRoute.model, errorCode],
        );
        await client.query(
          "UPDATE personal_memory_refresh_settings SET last_status='budget_blocked',last_started_at=NOW(),last_finished_at=NOW(),updated_at=NOW() WHERE user_id=$1",
          [userId],
        );
        await client.query("COMMIT");
        return null;
      }
      const storedCursor = row.source_cursor ?? row.activation_cursor;
      const cursor = decodeMemoryRefreshCursor(storedCursor);
      if (storedCursor && !cursor) throw new Error("memory_refresh_cursor_invalid");
      const sources = await client.query<MemoryRefreshSourceMessage>(
        `SELECT am.created_at::text AS "createdAt", am.id::text AS id, am.content->>'text' AS text
           FROM agent_messages am
           JOIN agent_sessions s ON s.id = am.session_id
           JOIN tasks t ON t.id = s.task_id
           JOIN projects p ON p.id = t.project_id
           JOIN memberships m ON m.team_id = p.team_id AND m.user_id = $1
          WHERE am.role = 'user' AND am.message_type = 'message'
            AND am.content->>'type' = 'message' AND am.content->>'role' = 'user'
            AND am.content->'author'->>'id' = $1::text AND t.created_by = $1
            AND jsonb_typeof(am.content->'text') = 'string'
            AND NOT (am.content ? 'attachments')
            AND NOT (am.content ? 'files')
            AND NOT (am.content ? 'hidden_provider_context')
            AND COALESCE(am.content->>'source_kind', '') <> 'external_import'
            AND NOT EXISTS (SELECT 1 FROM memory_transfer_actions a WHERE a.source_message_id = am.id)
            AND ($2::timestamptz IS NULL OR (am.created_at, am.id) > ($2::timestamptz, $3::uuid))
          ORDER BY am.created_at, am.id
          LIMIT 201`,
        [userId, cursor?.createdAt ?? null, cursor?.id ?? null],
      );
      const daily = await client.query<MemoryItem>(
        `SELECT id,category,content,created_at,updated_at,revision
           FROM personal_memory
          WHERE user_id=$1 AND source_kind='daily_refresh' AND retired_at IS NULL
          ORDER BY category,created_at,id FOR SHARE`,
        [userId],
      );
      const reservedDailyMemory = reserveDailyMemory(daily.rows);
      const dailySnapshot = reservedDailyMemory.map(({ memoryId: _memoryId, ...item }) => item);
      const built = buildMemoryRefreshRequest(sources.rows, requestedRoute, dailySnapshot);
      if (!built.selected.length) {
        const status = built.pendingOversized ? "failed" : "empty_result";
        const errorCode = built.pendingOversized ? "memory_refresh_source_too_large" : null;
        await client.query(
          `INSERT INTO personal_memory_refresh_runs
             (user_id, local_date, source_count, source_bytes, request_bytes, admission_tokens,
              estimated_provider_tokens, base_revision, requested_provider, requested_model,
              reserved_cost_usd, consumed_cost_usd, released_cost_usd, status, error_code, finished_at)
           VALUES ($1,$2,0,0,$3,$4,$5,$6,$7,$8,0,0,0,$9,$10,NOW())`,
          [
            userId,
            localDate,
            built.requestBytes,
            built.admissionTokens,
            built.estimatedProviderTokens,
            Number(row.revision),
            MEMORY_REFRESH_PROVIDER,
            MEMORY_REFRESH_MODEL,
            status,
            errorCode,
          ],
        );
        await client.query(
          // $2 is pinned to text by the comparisons and cast to the enum only
          // where the column needs it. Without both casts Postgres deduces the
          // enum from the assignment and text from the CASE arms, refuses to
          // plan the statement (42P08), and the whole reservation transaction
          // rolls back — taking the failure bookkeeping that would have paused
          // this user with it, so the daemon retries forever.
          `UPDATE personal_memory_refresh_settings
              SET last_status=$2::personal_memory_refresh_status, last_started_at=NOW(), last_finished_at=NOW(),
                  consecutive_failures=CASE WHEN $2::text='failed' THEN consecutive_failures+1 ELSE 0 END,
                  enabled=CASE WHEN $2::text='failed' AND consecutive_failures+1 >= 2 THEN FALSE ELSE enabled END,
                  paused_reason=CASE WHEN $2::text='failed' AND consecutive_failures+1 >= 2 THEN 'two_consecutive_failures' ELSE paused_reason END,
                  updated_at=NOW() WHERE user_id=$1`,
          [userId, status],
        );
        await client.query("COMMIT");
        return null;
      }
      let pricedReservation: number;
      try {
        pricedReservation = reservationCostUsd(requestedRoute, built.estimatedProviderTokens, pricingResolver);
      } catch (error) {
        const errorCode = safeErrorCode(error);
        await client.query(
          `INSERT INTO personal_memory_refresh_runs
             (user_id,local_date,source_count,source_bytes,request_bytes,admission_tokens,
              estimated_provider_tokens,base_revision,requested_provider,requested_model,reserved_cost_usd,
              consumed_cost_usd,released_cost_usd,status,error_code,finished_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,0,0,'budget_blocked',$11,NOW())`,
          [
            userId,
            localDate,
            built.selected.length,
            built.selected.reduce((sum, message) => sum + new TextEncoder().encode(message.text).byteLength, 0),
            built.requestBytes,
            built.admissionTokens,
            built.estimatedProviderTokens,
            Number(row.revision),
            requestedRoute.provider,
            requestedRoute.model,
            errorCode,
          ],
        );
        await client.query(
          "UPDATE personal_memory_refresh_settings SET last_status='budget_blocked',last_started_at=NOW(),last_finished_at=NOW(),updated_at=NOW() WHERE user_id=$1",
          [userId],
        );
        await client.query("COMMIT");
        return null;
      }
      const monthly = await client.query<{ committed_cost: string | number }>(
        `SELECT COALESCE(SUM(
                  CASE WHEN status='reserved' THEN reserved_cost_usd ELSE COALESCE(consumed_cost_usd,0) END
                ),0) AS committed_cost
           FROM personal_memory_refresh_runs
          WHERE user_id=$1 AND created_at >= date_trunc('month', NOW())`,
        [userId],
      );
      const committedCost = Number(monthly.rows[0]?.committed_cost ?? 0);
      const budgetError =
        pricedReservation > Number(row.per_run_cap_usd)
          ? "memory_refresh_per_run_budget_blocked"
          : committedCost + pricedReservation > Number(row.monthly_cap_usd)
            ? "memory_refresh_monthly_budget_blocked"
            : null;
      if (budgetError) {
        await client.query(
          `INSERT INTO personal_memory_refresh_runs
             (user_id,local_date,source_count,source_bytes,request_bytes,admission_tokens,
              estimated_provider_tokens,base_revision,requested_provider,requested_model,reserved_cost_usd,
              consumed_cost_usd,released_cost_usd,status,error_code,finished_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,0,0,'budget_blocked',$11,NOW())`,
          [
            userId,
            localDate,
            built.selected.length,
            built.selected.reduce((sum, message) => sum + new TextEncoder().encode(message.text).byteLength, 0),
            built.requestBytes,
            built.admissionTokens,
            built.estimatedProviderTokens,
            Number(row.revision),
            MEMORY_REFRESH_PROVIDER,
            MEMORY_REFRESH_MODEL,
            budgetError,
          ],
        );
        await client.query(
          "UPDATE personal_memory_refresh_settings SET last_status='budget_blocked',last_started_at=NOW(),last_finished_at=NOW(),updated_at=NOW() WHERE user_id=$1",
          [userId],
        );
        await client.query("COMMIT");
        return null;
      }
      const first = built.selected[0];
      const last = built.selected.at(-1);
      if (!first || !last) throw new Error("memory_refresh_empty_prefix");
      const inserted = await client.query<{ id: string; attempt_id: string }>(
        `INSERT INTO personal_memory_refresh_runs
           (user_id,local_date,source_start_created_at,source_start_id,source_end_created_at,source_end_id,
            source_count,source_bytes,request_bytes,admission_tokens,estimated_provider_tokens,base_revision,
            requested_provider,requested_model,reserved_cost_usd,status,lease_expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'reserved',
                 NOW() + make_interval(mins => $16)) RETURNING id,attempt_id`,
        [
          userId,
          localDate,
          first.createdAt,
          first.id,
          last.createdAt,
          last.id,
          built.selected.length,
          built.selected.reduce((sum, message) => sum + new TextEncoder().encode(message.text).byteLength, 0),
          built.requestBytes,
          built.admissionTokens,
          built.estimatedProviderTokens,
          Number(row.revision),
          MEMORY_REFRESH_PROVIDER,
          MEMORY_REFRESH_MODEL,
          pricedReservation,
          MEMORY_REFRESH_LEASE_MINUTES,
        ],
      );
      const run = inserted.rows[0];
      if (!run) throw new Error("memory_refresh_reservation_failed");
      await client.query(
        "UPDATE personal_memory_refresh_settings SET last_status='reserved',last_started_at=NOW(),updated_at=NOW() WHERE user_id=$1",
        [userId],
      );
      await client.query("COMMIT");
      return {
        id: run.id,
        attemptId: run.attempt_id,
        userId,
        localDate,
        baseRevision: Number(row.revision),
        baseCursor: row.source_cursor,
        selected: built.selected,
        reservedDailyMemory,
        request: built.request,
        reservedCostUsd: pricedReservation,
        estimatedProviderTokens: built.estimatedProviderTokens,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async function settleFailure(
    reservation: RefreshReservation,
    error: unknown,
    result?: MemoryRefreshDistillationResult,
  ): Promise<void> {
    const errorCode = safeErrorCode(error);
    const settlement = validatedSettlement(reservation, result);
    const status =
      errorCode === "memory_refresh_conflict"
        ? "conflict"
        : errorCode === "memory_refresh_access_revoked"
          ? "conflict_access_revoked"
          : "failed";
    // `effective_*` stores the route the pinned invocation accepted, not a
    // provider-resolved model claim.
    await pool.query(
      `WITH run_update AS (
         UPDATE personal_memory_refresh_runs
            SET status=$2::personal_memory_refresh_status,error_code=$3,effective_provider=$4,effective_model=$5,
                consumed_cost_usd=$6,released_cost_usd=$7,input_tokens=$8,output_tokens=$9,
                lease_expires_at=NULL,finished_at=NOW()
          WHERE id=$1 AND attempt_id=$10 AND status='reserved' RETURNING user_id
       )
       UPDATE personal_memory_refresh_settings settings
          SET last_status=$2::personal_memory_refresh_status,last_finished_at=NOW(),
              consecutive_failures=CASE WHEN $2='failed' THEN LEAST(2,consecutive_failures+1) ELSE consecutive_failures END,
              enabled=CASE WHEN $2='failed' AND consecutive_failures+1 >= 2 THEN FALSE ELSE enabled END,
              paused_reason=CASE WHEN $2='failed' AND consecutive_failures+1 >= 2 THEN 'two_consecutive_failures' ELSE paused_reason END,
              updated_at=NOW()
         FROM run_update WHERE settings.user_id=run_update.user_id`,
      [
        reservation.id,
        status,
        errorCode,
        settlement.acceptedProvider,
        settlement.acceptedModel,
        settlement.consumedCostUsd,
        settlement.releasedCostUsd,
        settlement.inputTokens,
        settlement.outputTokens,
        reservation.attemptId,
      ],
    );
  }

  async function commit(
    reservation: RefreshReservation,
    candidates: readonly MemoryRefreshCandidate[],
    result: MemoryRefreshDistillationResult,
  ): Promise<void> {
    const settlement = validatedSettlement(reservation, result);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const attempt = await client.query<{ id: string }>(
        "SELECT id FROM personal_memory_refresh_runs WHERE id=$1 AND attempt_id=$2 AND status='reserved' FOR UPDATE",
        [reservation.id, reservation.attemptId],
      );
      if (!attempt.rows[0]) throw new Error("memory_refresh_attempt_fenced");
      await client.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [reservation.userId]);
      const stateResult = await client.query<RefreshStateRow>(
        "SELECT revision,source_cursor,activation_cursor FROM personal_memory_state WHERE user_id=$1 FOR UPDATE",
        [reservation.userId],
      );
      const state = stateResult.rows[0];
      if (
        !state ||
        Number(state.revision) !== reservation.baseRevision ||
        state.source_cursor !== reservation.baseCursor
      ) {
        throw new Error("memory_refresh_conflict");
      }
      const access = await client.query<{ count: string }>(
        `SELECT COUNT(DISTINCT am.id)::text AS count
           FROM agent_messages am JOIN agent_sessions s ON s.id=am.session_id
           JOIN tasks t ON t.id=s.task_id JOIN projects p ON p.id=t.project_id
           JOIN memberships m ON m.team_id=p.team_id AND m.user_id=$1
          WHERE am.id=ANY($2::uuid[]) AND am.role='user' AND am.message_type='message'
            AND am.content->>'type'='message' AND am.content->>'role'='user'
            AND am.content->'author'->>'id'=$1::text AND t.created_by=$1
            AND jsonb_typeof(am.content->'text')='string'
            AND NOT (am.content ? 'attachments')
            AND NOT (am.content ? 'files')
            AND NOT (am.content ? 'hidden_provider_context')
            AND COALESCE(am.content->>'source_kind','') <> 'external_import'
            AND NOT EXISTS (SELECT 1 FROM memory_transfer_actions a WHERE a.source_message_id=am.id)`,
        [reservation.userId, reservation.selected.map((message) => message.id)],
      );
      if (Number(access.rows[0]?.count ?? 0) !== reservation.selected.length) {
        throw new Error("memory_refresh_access_revoked");
      }
      const retained = await client.query<MemoryItem>(
        "SELECT id,category,content,created_at,updated_at,source_kind,source_message_id,revision FROM personal_memory WHERE user_id=$1 AND retired_at IS NULL AND source_kind <> 'daily_refresh' ORDER BY category,created_at,id",
        [reservation.userId],
      );
      const daily = await client.query<MemoryItem>(
        "SELECT id,category,content,created_at,updated_at,source_kind,source_message_id,revision FROM personal_memory WHERE user_id=$1 AND source_kind='daily_refresh' AND retired_at IS NULL FOR UPDATE",
        [reservation.userId],
      );
      const dailyById = new Map(daily.rows.map((row) => [row.id, row] as const));
      const dailyByHandle = new Map(
        reservation.reservedDailyMemory.map(({ handle, memoryId }) => [handle, dailyById.get(memoryId)] as const),
      );
      if (
        dailyByHandle.size !== reservation.reservedDailyMemory.length ||
        daily.rows.length !== reservation.reservedDailyMemory.length ||
        reservation.reservedDailyMemory.some((item) => {
          const current = dailyByHandle.get(item.handle);
          return (
            !current ||
            Number(current.revision ?? 1) !== item.revision ||
            current.category !== item.category ||
            current.content !== item.content
          );
        })
      ) {
        throw new Error("memory_refresh_conflict");
      }
      const projectedDaily = new Map(daily.rows.map((row) => [row.id, { ...row }] as const));
      for (const operation of candidates) {
        if (operation.op === "update" || operation.op === "remove") {
          const target = dailyByHandle.get(operation.target);
          if (!target || Number(target.revision ?? 0) !== operation.expected_revision)
            throw new Error("memory_refresh_output_invalid");
          if (operation.op === "update") {
            if (target.category !== operation.category || target.content !== operation.content) {
              projectedDaily.set(target.id, { ...target, category: operation.category, content: operation.content });
            }
          } else {
            projectedDaily.delete(target.id);
          }
        }
      }
      const known = new Set(
        [...retained.rows, ...projectedDaily.values()].map((item) => `${item.category}\u0000${digest(item.content)}`),
      );
      const selected = candidates
        .filter((item): item is Extract<MemoryRefreshCandidate, { op: "add" }> => item.op === "add")
        .filter((item) => {
          const key = `${item.category}\u0000${digest(item.content)}`;
          if (known.has(key)) return false;
          known.add(key);
          return true;
        });
      const projected: MemoryItem[] = [
        ...retained.rows,
        ...projectedDaily.values(),
        ...selected.map((item, index) => ({
          id: `daily-${index}`,
          ...item,
          created_at: "",
          updated_at: "",
        })),
      ];
      const finalAdmission = memoryAdmission(projected);
      if (finalAdmission.renderedBytes > MEMORY_LIMIT_BYTES || finalAdmission.estimatedTokens > MEMORY_LIMIT_TOKENS) {
        throw new Error("memory_budget_exceeded");
      }
      const sourceMessageId = reservation.selected.at(-1)?.id ?? null;
      for (const operation of candidates) {
        if (operation.op === "add") continue;
        const target = dailyByHandle.get(operation.target);
        if (!target) throw new Error("memory_refresh_output_invalid");
        if (operation.op === "update") {
          if (target.category === operation.category && target.content === operation.content) continue;
          await client.query(
            `UPDATE personal_memory
                SET category=$1,content=$2,content_digest=$3,revision=revision+1,
                    source_message_id=$4,updated_at=NOW()
              WHERE id=$5 AND user_id=$6 AND source_kind='daily_refresh' AND retired_at IS NULL`,
            [
              operation.category,
              operation.content,
              digest(operation.content),
              sourceMessageId,
              target.id,
              reservation.userId,
            ],
          );
          await client.query(
            `INSERT INTO personal_memory_versions
               (memory_id,revision,category,content,source_kind,source_message_id)
             VALUES ($1,$2,$3,$4,'daily_refresh',$5)`,
            [target.id, Number(target.revision ?? 0) + 1, operation.category, operation.content, sourceMessageId],
          );
        } else {
          await client.query(
            `UPDATE personal_memory SET retired_at=NOW(),retire_reason=$1,updated_at=NOW()
              WHERE id=$2 AND user_id=$3 AND source_kind='daily_refresh' AND retired_at IS NULL`,
            [operation.reason, target.id, reservation.userId],
          );
        }
      }
      for (const item of selected) {
        const inserted = await client.query<{ id: string; revision: number }>(
          `INSERT INTO personal_memory (user_id,category,content,content_digest,source_kind,source_message_id)
           VALUES ($1,$2,$3,$4,'daily_refresh',$5) RETURNING id,revision`,
          [reservation.userId, item.category, item.content, digest(item.content), sourceMessageId],
        );
        const memory = inserted.rows[0];
        if (memory) {
          await client.query(
            `INSERT INTO personal_memory_versions (memory_id,revision,category,content,source_kind,source_message_id)
             VALUES ($1,$2,$3,$4,'daily_refresh',$5)`,
            [memory.id, memory.revision, item.category, item.content, sourceMessageId],
          );
        }
      }
      const end = reservation.selected.at(-1);
      if (!end) throw new Error("memory_refresh_empty_prefix");
      const nextRevision = reservation.baseRevision + 1;
      await client.query(
        `UPDATE personal_memory_state SET revision=$2,source_cursor=$3,last_refreshed_at=NOW(),updated_at=NOW()
          WHERE user_id=$1`,
        [reservation.userId, nextRevision, encodeMemoryRefreshCursor(end)],
      );
      const runStatus = candidates.length ? "succeeded" : "empty_result";
      await client.query(
        `UPDATE personal_memory_refresh_runs
            SET status=$9::personal_memory_refresh_status,effective_provider=$2,effective_model=$3,consumed_cost_usd=$4,
                released_cost_usd=$5,input_tokens=$6,output_tokens=$7,resulting_revision=$8,
                lease_expires_at=NULL,finished_at=NOW()
          WHERE id=$1 AND attempt_id=$10 AND status='reserved'`,
        [
          reservation.id,
          result.acceptedProvider,
          result.acceptedModel,
          settlement.consumedCostUsd,
          settlement.releasedCostUsd,
          settlement.inputTokens,
          settlement.outputTokens,
          nextRevision,
          runStatus,
          reservation.attemptId,
        ],
      );
      await client.query(
        `UPDATE personal_memory_refresh_settings SET last_status=$2::personal_memory_refresh_status,last_finished_at=NOW(),
            consecutive_failures=0,paused_reason=NULL,updated_at=NOW() WHERE user_id=$1`,
        [reservation.userId, runStatus],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async function runUser(
    userId: string,
    abortSignal: AbortSignal = new AbortController().signal,
  ): Promise<"skipped" | "succeeded" | "failed"> {
    if (!distiller) throw new Error("memory_refresh_distiller_unavailable");
    const reservation = await reserve(userId);
    if (!reservation) return "skipped";
    let result: MemoryRefreshDistillationResult | undefined;
    let leaseRenewal: ReturnType<typeof setInterval> | null = null;
    try {
      const started = await pool.query(
        `UPDATE personal_memory_refresh_runs
            SET provider_invocation_started_at=NOW(),lease_expires_at=NOW() + make_interval(mins => $3)
          WHERE id=$1 AND attempt_id=$2 AND status='reserved'`,
        [reservation.id, reservation.attemptId, MEMORY_REFRESH_LEASE_MINUTES],
      );
      if (started.rowCount !== 1) throw new Error("memory_refresh_attempt_fenced");
      leaseRenewal = setInterval(() => {
        void pool
          .query(
            `UPDATE personal_memory_refresh_runs
                SET lease_expires_at=NOW() + make_interval(mins => $3)
              WHERE id=$1 AND attempt_id=$2 AND status='reserved'`,
            [reservation.id, reservation.attemptId, MEMORY_REFRESH_LEASE_MINUTES],
          )
          .catch(() => undefined);
      }, MEMORY_REFRESH_LEASE_RENEWAL_MS);
      leaseRenewal.unref?.();
      if (abortSignal.aborted) throw new Error("memory_refresh_shutdown");
      result = await distiller.distill({
        request: reservation.request,
        provider: MEMORY_REFRESH_PROVIDER,
        model: MEMORY_REFRESH_MODEL,
        maxCostUsd: reservation.reservedCostUsd,
        maxOutputTokens: MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS,
        refreshRunId: reservation.id,
        refreshAttemptId: reservation.attemptId,
        abortSignal,
      });
      if (abortSignal.aborted) throw new Error("memory_refresh_shutdown");
      if (
        !Number.isFinite(result.costUsd) ||
        result.costUsd < 0 ||
        !Number.isInteger(result.inputTokens) ||
        result.inputTokens < 0 ||
        !Number.isInteger(result.outputTokens) ||
        result.outputTokens < 0
      ) {
        throw new Error("memory_refresh_usage_invalid");
      }
      if (result.acceptedProvider !== MEMORY_REFRESH_PROVIDER || result.acceptedModel !== MEMORY_REFRESH_MODEL) {
        throw new Error("memory_refresh_route_mismatch");
      }
      if (
        result.costUsd > reservation.reservedCostUsd ||
        result.inputTokens > reservation.estimatedProviderTokens ||
        result.outputTokens > MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS
      ) {
        throw new Error("memory_refresh_reservation_exceeded");
      }
      const candidates = parseMemoryRefreshOutput(result.output);
      await commit(reservation, candidates, result);
      return "succeeded";
    } catch (error) {
      if (error instanceof MemoryRefreshDistillationError) result = error.observedResult;
      await settleFailure(reservation, error, result);
      if (safeErrorCode(error) === MEMORY_REFRESH_CLEANUP_FAILED) throw error;
      return "failed";
    } finally {
      if (leaseRenewal) clearInterval(leaseRenewal);
    }
  }

  async function recoverStaleReservations(limit = 20): Promise<number> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const stale = await client.query<{
        id: string;
        user_id: string;
        provider_invocation_started_at: string | null;
      }>(
        `SELECT id,user_id,provider_invocation_started_at
           FROM personal_memory_refresh_runs
          WHERE status='reserved' AND lease_expires_at <= NOW()
          ORDER BY lease_expires_at,id
          LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [limit],
      );
      for (const row of stale.rows) {
        const ambiguousSpend = row.provider_invocation_started_at !== null;
        await client.query(
          `UPDATE personal_memory_refresh_runs
              SET attempt_id=gen_random_uuid(),status='failed',
                  error_code=$2,consumed_cost_usd=CASE WHEN $3 THEN reserved_cost_usd ELSE 0 END,
                  released_cost_usd=CASE WHEN $3 THEN 0 ELSE reserved_cost_usd END,
                  lease_expires_at=NULL,recovered_at=NOW(),finished_at=NOW()
            WHERE id=$1 AND status='reserved'`,
          [
            row.id,
            ambiguousSpend ? "memory_refresh_stale_ambiguous_spend" : "memory_refresh_stale_before_provider_invocation",
            ambiguousSpend,
          ],
        );
        await client.query(
          `UPDATE personal_memory_refresh_settings
              SET last_status='failed',last_finished_at=NOW(),
                  consecutive_failures=LEAST(2,consecutive_failures+1),
                  enabled=CASE WHEN consecutive_failures+1 >= 2 THEN FALSE ELSE enabled END,
                  paused_reason=CASE WHEN consecutive_failures+1 >= 2 THEN 'two_consecutive_failures' ELSE paused_reason END,
                  updated_at=NOW()
            WHERE user_id=$1`,
          [row.user_id],
        );
      }
      await client.query("COMMIT");
      return stale.rows.length;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  return { ensureSettings: getSettings, getSettings, updateSettings, dueUserIds, runUser, recoverStaleReservations };
}

export type MemoryRefreshService = ReturnType<typeof createMemoryRefreshService>;
