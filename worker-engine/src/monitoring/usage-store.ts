import { turnPayerTeamIdSql } from "@/billing/turn-payer-team.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProviderAuthSource, ProviderFundingSource } from "@/integrations/provider-subscription-contract.ts";
import { cursorServiceEmail } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";
import { isValidUUID } from "@/shared/validation.ts";
import { buildBrokerExcessRecordsSql, buildBrokerModelBreakdown } from "./broker-model-breakdown.ts";
import {
  buildCursorLedgerModelSql,
  buildCursorLedgerSummarySql,
  CURSOR_USAGE_MODEL_LIKE,
  type CursorLedgerModelRow,
  type CursorLedgerSummaryRow,
  cursorLedgerAppliesTo,
} from "./cursor/ledger-usage.ts";
import {
  attachModelsToDaily,
  buildDailyModelSql,
  type DailyModelCost,
  type DailyModelRow,
  type UsageCostColumn,
} from "./daily-model-breakdown.ts";
import {
  buildTeamProfitabilitySql,
  parseTeamProfitabilityRows,
  type TeamProfitability,
  type TeamProfitabilityRow,
} from "./team-profitability.ts";
import { type TokenUsageAttempt, withTokenUsageAttemptMetadata } from "./token-usage-attempt.ts";
import { buildWhereClause } from "./usage-filters.ts";
import { usageTypeCostColumnsSql } from "./usage-type-buckets.ts";
import {
  assembleBrokerUsageDetails,
  assembleUserUsageDetail,
  BROKER_EXCESS_MODEL,
  type BrokerUsageRecordRow,
  buildHistoricalBrokerUsageSql,
  buildUserIdentitySql,
  buildUserUsageRunsSql,
  buildUserUsageTasksSql,
  buildUserUsageTotalsSql,
  type HistoricalBrokerUsageRow,
  hasBrokerObservations,
  type UserIdentityRow,
  type UserUsageDetail,
  type UserUsageRunRow,
  type UserUsageTaskRow,
  type UserUsageTotalsRow,
} from "./user-usage-detail.ts";

export type { TeamProfitability } from "./team-profitability.ts";
export type { UserUsageDetail } from "./user-usage-detail.ts";

const log = createLogger("usage-store");

export type UsageType =
  | "token"
  | "image_gen"
  | "video_gen"
  | "sandbox_compute"
  | "audio_transcription"
  | "connector_usage"
  | "drive_storage";
export type UsageAuthSource = ProviderAuthSource;
export type UsageFundingSource = "personal_subscription" | "studio";

/**
 * Provenance of `cost_usd`:
 * - `sdk` — provider-reported cost via the agent SDK (Claude `total_cost_usd`,
 *   trusted only on single-inference turns).
 * - `provider` — provider-reported cost from a tool result (OpenRouter
 *   `usage.cost` for image/video/embedding generation).
 * - `local_estimate` — computed from token counts × the pricing table.
 * - `fallback_unknown_model` — token estimate at a conservative provider-tier
 *   fallback rate because the model was not in the pricing table.
 * - `anthropic_api` — reconciled against Anthropic's usage API (reserved).
 *
 * Mirrors the CHECK constraint in migration 108.
 */
export type CostUsdSource = "sdk" | "provider" | "local_estimate" | "fallback_unknown_model" | "anthropic_api";

export interface UsageRecord {
  id: string;
  run_id: string | null;
  session_id: string | null;
  user_id: string | null;
  team_id: string | null;
  type: UsageType;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  cost_usd: number;
  studio_billable_cost_usd: number;
  cost_usd_source: CostUsdSource;
  provider_auth_selection_id: string | null;
  auth_source: UsageAuthSource;
  funding_source: UsageFundingSource;
  reconciled_at: string | null;
  raw_usage_json: unknown | null;
  phase: string | null;
  role: string | null;
  recorded_at: string;
}

export interface InsertUsageParams {
  /** Legacy v1 runs.id. Either runId or sessionId must be set; the v2 worker uses sessionId. */
  runId?: string;
  /** v2 agent_sessions.id. Either runId or sessionId must be set. */
  sessionId?: string;
  type: UsageType;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  phase?: string;
  role?: string;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  costUsdSource?: CostUsdSource;
  rawUsageJson?: unknown;
  /** Stable occurrence key for idempotent image/video billing replay. */
  idempotencyKey?: string;
  /** DigitalOcean runtime server the turn ran on (migration 144); NULL for non-droplet rows. */
  runtimeServerId?: string;
  /** Immutable root-turn selection snapshot; omitted for legacy and Studio tool rows. */
  providerAuthSelectionId?: string;
  authSource?: UsageAuthSource;
  fundingSource?: UsageFundingSource;
  /** UUID frozen from the persisted root message author, when available. */
  actorUserId?: string;
  /**
   * The turn's user message, when the row belongs to a turn: the row is billed to the team that
   * turn was admitted against (`turnPayerTeamIdSql`), not to whatever the live rule says now.
   */
  turnMessageId?: string;
}

/** An attempt names its turn by `messageId`, so it takes no separate `turnMessageId`. */
export interface InsertTokenAttemptParams
  extends Omit<InsertUsageParams, "runId" | "sessionId" | "type" | "turnMessageId"> {
  sessionId: string;
  type: "token";
  messageId: string;
  attemptIndex: number;
  occurrenceKey: string;
  codexUsageCumulative?: TokenUsageAttempt["codexUsageCumulative"];
}

export interface StandaloneAudioTranscriptionUsageKey {
  userId: string;
  idempotencyKey: string;
}

export interface InsertStandaloneAudioTranscriptionUsageParams extends StandaloneAudioTranscriptionUsageKey {
  teamId: string | null;
  transcript: string;
  durationSeconds: number;
  costUsd: number;
}

export interface StandaloneAudioTranscriptionUsage {
  transcript: string;
  durationSeconds: number;
  costUsd: number;
}

/** Stored provider-normalized counters; cache reads/writes remain separate from uncached input. */
export interface UsageTokenCounts {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

interface UsageTokenSources {
  studio_tokens: UsageTokenCounts;
  /** Includes both connected subscriptions and custom proxies. */
  subscription_tokens: UsageTokenCounts;
}

const TOKEN_COUNTER_COLUMNS = [
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
] as const;

export const ZERO_TOKEN_COUNTS: Readonly<UsageTokenCounts> = Object.freeze({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
});

/** A token-source column as the pg driver hands it back; absent when a row source does not select it. */
type TokenCountsRowValue = Partial<Record<keyof UsageTokenCounts, number | string>> | null | undefined;
type TokenSourcesRow = { studio_tokens?: TokenCountsRowValue; subscription_tokens?: TokenCountsRowValue };

/**
 * Parse one json_build_object counter set at the row boundary. The summary and
 * per-user SQL always select both sets with all four counters; the zero default
 * exists only so pool-mock fixtures written before these columns still parse.
 */
function parseTokenCounts(value: TokenCountsRowValue): UsageTokenCounts {
  const counts = { ...ZERO_TOKEN_COUNTS };
  for (const column of TOKEN_COUNTER_COLUMNS) counts[column] = Number(value?.[column] ?? 0);
  return counts;
}

function parseTokenSources(row: TokenSourcesRow): UsageTokenSources {
  return {
    studio_tokens: parseTokenCounts(row.studio_tokens),
    subscription_tokens: parseTokenCounts(row.subscription_tokens),
  };
}

export interface UsageSummary extends UsageTokenSources {
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_usd: number;
  /** Cursor's token-metered amount, including sponsored allowance usage. */
  cursor_metered_cost_usd: number;
  /** Cursor metered amount not charged by the provider. */
  cursor_sponsored_cost_usd: number;
  total_records: number;
  token_cost_usd: number;
  image_gen_cost_usd: number;
  video_gen_cost_usd: number;
  /** Connected-app usage (`connector_usage`), shown as "Apps". */
  connector_usage_cost_usd: number;
  other_cost_usd: number;
  image_gen_count: number;
  video_gen_count: number;
  run_count: number;
  previous_period: UsageSummary | null;
}

export interface UserUsage extends UsageTokenSources {
  user_id: string;
  email: string;
  name: string | null;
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
}

export interface RoleUsage {
  role: string;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_usd: number;
  total_records: number;
  run_count: number;
}

export interface TaskUsage {
  task_id: string;
  task_title: string;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_usd: number;
  total_records: number;
  run_count: number;
}

export interface ModelUsage {
  model: string;
  type: UsageType;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_usd: number;
  total_records: number;
}

export interface CacheStats {
  model: string;
  input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
  cache_hit_pct: number;
}

export interface DailyUsage {
  date: string;
  total_cost_usd: number;
  token_cost_usd: number;
  image_gen_cost_usd: number;
  video_gen_cost_usd: number;
  /** Connected-app usage (`connector_usage`), shown as "Apps". */
  connector_usage_cost_usd: number;
  other_cost_usd: number;
  total_records: number;
  /** Per-model cost split for this day, sorted desc by cost (chart tooltip). */
  models: DailyModelCost[];
}

export interface RunUsage {
  run_id: string | null;
  session_id: string | null;
  task_id: string | null;
  task_title: string | null;
  user_email: string | null;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_usd: number;
  records: UsageRecord[];
}

export interface UsageFilters {
  from?: string;
  to?: string;
  teamId?: string;
  userId?: string;
}

export interface UsageStore {
  insert(params: InsertUsageParams): Promise<void>;
  /** Awaited root-turn writer. Returns false when this message attempt was already billed. */
  insertTokenAttempt(params: InsertTokenAttemptParams): Promise<boolean>;
  getSummary(filters: UsageFilters): Promise<UsageSummary>;
  getByUser(filters: UsageFilters): Promise<UserUsage[]>;
  getTeamProfitability(filters?: UsageFilters): Promise<TeamProfitability[]>;
  getByModel(filters: UsageFilters): Promise<ModelUsage[]>;
  getByRole(filters: UsageFilters): Promise<RoleUsage[]>;
  getByTask(filters: UsageFilters): Promise<TaskUsage[]>;
  getDaily(filters: UsageFilters): Promise<DailyUsage[]>;
  getUserUsageDetail(userId: string, filters: UsageFilters): Promise<UserUsageDetail | null>;
  getRunUsage(runId: string): Promise<RunUsage | null>;
  getCacheStats(filters: UsageFilters): Promise<CacheStats[]>;
}

/**
 * Provider cost powers admin analytics. Studio-billable cost is the only base
 * that may be converted into customer credit spend: personal-provider rows
 * deliberately retain provider cost while contributing $0 to Studio billing.
 */
export type UsageCostBasis = "provider" | "studio_billable";

export interface CreateUsageStoreOptions {
  costBasis?: UsageCostBasis;
}

export interface StandaloneAudioUsageStore {
  findStandaloneAudioTranscriptionUsage(
    params: StandaloneAudioTranscriptionUsageKey,
  ): Promise<StandaloneAudioTranscriptionUsage | null>;
  insertStandaloneAudioTranscriptionUsage(
    params: InsertStandaloneAudioTranscriptionUsageParams,
  ): Promise<StandaloneAudioTranscriptionUsage | null>;
}

type SummaryRow = TokenSourcesRow & {
  total_input_tokens: string;
  total_output_tokens: string;
  total_cost_usd: string;
  total_records: string;
  token_cost_usd: string;
  image_gen_cost_usd: string;
  video_gen_cost_usd: string;
  connector_usage_cost_usd: string;
  other_cost_usd: string;
  image_gen_count: string;
  video_gen_count: string;
  run_count: string;
};

const ATTACHMENT_COUNT_SQL = "COUNT(DISTINCT COALESCE(ur.run_id::text, ur.session_id::text))";

// These source names and columns are owned here, never interpolated from request input.
const TOKEN_SOURCE_FUNDING: readonly (readonly [keyof UsageTokenSources, ProviderFundingSource])[] = [
  ["studio_tokens", "studio"],
  ["subscription_tokens", "personal_subscription"],
];
const TOKEN_SOURCE_COUNTS_SQL = TOKEN_SOURCE_FUNDING.map(([alias, fundingSource]) => {
  return `json_build_object(${TOKEN_COUNTER_COLUMNS.map(
    (column) =>
      `'${column}', COALESCE(SUM(ur.${column}) FILTER (WHERE ur.type = 'token' AND ur.funding_source = '${fundingSource}'), 0)`,
  ).join(", ")}) AS ${alias}`;
}).join(",\n");

function buildSummarySql(costColumn: UsageCostColumn): string {
  return `SELECT
  ${TOKEN_SOURCE_COUNTS_SQL},
  COALESCE(SUM(ur.input_tokens), 0) AS total_input_tokens,
  COALESCE(SUM(ur.output_tokens), 0) AS total_output_tokens,
  COALESCE(SUM(ur.${costColumn}), 0) AS total_cost_usd,
  COUNT(*) AS total_records,
  ${usageTypeCostColumnsSql(`ur.${costColumn}`)},
  COUNT(*) FILTER (WHERE ur.type = 'image_gen') AS image_gen_count,
  COUNT(*) FILTER (WHERE ur.type = 'video_gen') AS video_gen_count,
  ${ATTACHMENT_COUNT_SQL} AS run_count
FROM usage_records ur`;
}

function parseSummaryRow(row: SummaryRow, previousPeriod: UsageSummary | null): UsageSummary {
  return {
    ...parseTokenSources(row),
    total_input_tokens: parseInt(row.total_input_tokens, 10),
    total_output_tokens: parseInt(row.total_output_tokens, 10),
    total_cost_usd: parseFloat(row.total_cost_usd),
    cursor_metered_cost_usd: 0,
    cursor_sponsored_cost_usd: 0,
    total_records: parseInt(row.total_records, 10),
    token_cost_usd: parseFloat(row.token_cost_usd),
    image_gen_cost_usd: parseFloat(row.image_gen_cost_usd),
    video_gen_cost_usd: parseFloat(row.video_gen_cost_usd),
    connector_usage_cost_usd: parseFloat(row.connector_usage_cost_usd),
    other_cost_usd: parseFloat(row.other_cost_usd),
    image_gen_count: parseInt(row.image_gen_count, 10),
    video_gen_count: parseInt(row.video_gen_count, 10),
    run_count: parseInt(row.run_count, 10),
    previous_period: previousPeriod,
  };
}

type StandaloneAudioTranscriptionUsageRow = {
  cost_usd: string | number;
  raw_usage_json: unknown;
};

function parseStandaloneAudioTranscriptionUsage(
  row: StandaloneAudioTranscriptionUsageRow | undefined,
): StandaloneAudioTranscriptionUsage | null {
  if (!row) return null;
  let raw = row.raw_usage_json;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const payload = raw as Record<string, unknown>;
  if (
    typeof payload.transcript !== "string" ||
    typeof payload.duration_seconds !== "number" ||
    !Number.isFinite(payload.duration_seconds) ||
    payload.duration_seconds < 0 ||
    typeof payload.cost_usd !== "number" ||
    !Number.isFinite(payload.cost_usd) ||
    payload.cost_usd < 0
  ) {
    return null;
  }
  const storedCost = typeof row.cost_usd === "number" ? row.cost_usd : Number.parseFloat(row.cost_usd);
  if (!Number.isFinite(storedCost)) return null;
  return {
    transcript: payload.transcript,
    durationSeconds: payload.duration_seconds,
    costUsd: storedCost,
  };
}

/** A turn's message id as the uuid the payer read takes; anything else names no persisted turn. */
function turnMessageUuid(messageId: string | undefined): string | null {
  return messageId && isValidUUID(messageId) ? messageId : null;
}

/**
 * The partial unique index an idempotent insert arbitrates on, and the kinds
 * that share it: the media index (migration 176); kinds without a key insert
 * NULL there, which never conflicts. Connected-app usage has its own index
 * (migration 346) and its own writer (`insertConnectorUsage`).
 */
function usageIdempotencyScope(): { conflictSql: string; types: readonly UsageType[] } {
  return {
    conflictSql:
      "ON CONFLICT (idempotency_key) WHERE type IN ('image_gen', 'video_gen') AND idempotency_key IS NOT NULL DO NOTHING",
    types: ["image_gen", "video_gen"],
  };
}

export function createUsageStore(
  pool: PgPool,
  { costBasis = "provider" }: CreateUsageStoreOptions = {},
): UsageStore & StandaloneAudioUsageStore {
  const costColumn: UsageCostColumn = costBasis === "studio_billable" ? "studio_billable_cost_usd" : "cost_usd";
  const cost = `ur.${costColumn}`;
  const summarySql = buildSummarySql(costColumn);
  // Provider-cost views that fold in the Cursor ledger take Cursor's cost from
  // the ledger (the vendor's real charge) and drop Studio's own billed rows for
  // the same turns, so no Cursor turn is counted twice. Every other view keeps
  // the rows: they are the only attributable record of a Cursor turn.
  function usageWindowOutsideCursorLedger(filters: UsageFilters): { clause: string; params: unknown[] } {
    const window = buildWhereClause(filters, 0);
    if (costBasis !== "provider" || !cursorLedgerAppliesTo(filters)) return window;
    const notCursor = `ur.model NOT LIKE $${window.params.length + 1}`;
    return {
      clause: window.clause ? `${window.clause} AND ${notCursor}` : `WHERE ${notCursor}`,
      params: [...window.params, CURSOR_USAGE_MODEL_LIKE],
    };
  }
  // Add reconciled Cursor usage (cursor_usage_events ledger) into a summary.
  // The ledger exposes the vendor charge separately from sponsored allowance,
  // while Cursor remains unattributable to a Studio team/user.
  async function applyCursorLedgerToSummary(summary: UsageSummary, filters: UsageFilters): Promise<UsageSummary> {
    if (costBasis !== "provider") return summary;
    const cursorSql = buildCursorLedgerSummarySql(filters, cursorServiceEmail());
    if (!cursorSql) return summary;
    const { rows } = await pool.query<CursorLedgerSummaryRow>(cursorSql.sql, cursorSql.params);
    const row = rows[0];
    if (!row) return summary;
    const chargedCost = parseFloat(row.total_cost_usd);
    const meteredCost = parseFloat(row.total_metered_cost_usd);
    const sponsoredCost = parseFloat(row.total_sponsored_cost_usd);
    if (!(chargedCost > 0) && !(meteredCost > 0) && parseInt(row.total_records, 10) === 0) return summary;
    const cursorInput = parseInt(row.total_input_tokens, 10);
    const cursorOutput = parseInt(row.total_output_tokens, 10);
    return {
      ...summary,
      total_cost_usd: summary.total_cost_usd + chargedCost,
      token_cost_usd: summary.token_cost_usd + chargedCost,
      cursor_metered_cost_usd: summary.cursor_metered_cost_usd + meteredCost,
      cursor_sponsored_cost_usd: summary.cursor_sponsored_cost_usd + sponsoredCost,
      total_input_tokens: summary.total_input_tokens + cursorInput,
      total_output_tokens: summary.total_output_tokens + cursorOutput,
      // Cursor runs on Studio's own Cursor account, so its ledger tokens are Studio-funded.
      studio_tokens: {
        ...summary.studio_tokens,
        input_tokens: summary.studio_tokens.input_tokens + cursorInput,
        output_tokens: summary.studio_tokens.output_tokens + cursorOutput,
      },
      total_records: summary.total_records + parseInt(row.total_records, 10),
    };
  }

  return {
    async insertTokenAttempt(params: InsertTokenAttemptParams): Promise<boolean> {
      const rawJson = JSON.stringify(
        withTokenUsageAttemptMetadata(params.rawUsageJson, {
          messageId: params.messageId,
          attemptIndex: params.attemptIndex,
          occurrenceKey: params.occurrenceKey,
        }),
      );
      const cumulativeJson = params.codexUsageCumulative ? JSON.stringify(params.codexUsageCumulative) : null;
      const { rows } = await pool.query<{ inserted: boolean }>(
        `WITH inserted AS (
           INSERT INTO usage_records (
             session_id, user_id, team_id, type, model,
             input_tokens, output_tokens,
             cache_creation_input_tokens, cache_read_input_tokens,
             cost_usd, cost_usd_source, raw_usage_json,
             phase, role, runtime_server_id,
             provider_auth_selection_id, auth_source, funding_source
           )
           SELECT $1, COALESCE($16::uuid, t.created_by),
                  ${turnPayerTeamIdSql("t", "COALESCE($16::uuid, t.created_by)", "$18::uuid")}, 'token', $2,
                  $3, $4, $5, $6, $7, $8, $9::jsonb,
                  $10, $11, $12, $13, $14, $15
             FROM agent_sessions s
             JOIN tasks t ON s.task_id = t.id
            WHERE s.id = $1
           ON CONFLICT DO NOTHING
           RETURNING session_id
         ), updated AS (
           UPDATE agent_sessions s
              SET codex_usage_cumulative = $17::jsonb
             FROM inserted i
            WHERE s.id = i.session_id
              AND $17::jsonb IS NOT NULL
           RETURNING s.id
         )
         SELECT EXISTS(SELECT 1 FROM inserted) AS inserted,
                (SELECT count(*) FROM updated) AS updated_count`,
        [
          params.sessionId,
          params.model,
          params.inputTokens,
          params.outputTokens,
          params.cacheCreationTokens ?? 0,
          params.cacheReadTokens ?? 0,
          params.costUsd,
          params.costUsdSource ?? "local_estimate",
          rawJson,
          params.phase ?? null,
          params.role ?? null,
          params.runtimeServerId ?? null,
          params.providerAuthSelectionId ?? null,
          params.authSource ?? "studio",
          params.fundingSource ?? "studio",
          params.actorUserId ?? null,
          cumulativeJson,
          // The attempt's turn names the team it was admitted against.
          turnMessageUuid(params.messageId),
        ],
      );
      return rows[0]?.inserted === true;
    },

    async insert(params: InsertUsageParams): Promise<void> {
      if (params.type === "connector_usage") {
        // This path bills the chat's task owner/actor and team. An app charge
        // names its own payer (the turn author and the team the balance check
        // read), so it has its own writer.
        throw new Error("connector_usage is written by insertConnectorUsage, which names its payer");
      }
      const idempotency = usageIdempotencyScope();
      if (!params.runId && !params.sessionId) {
        log.error("Usage record dropped: neither runId nor sessionId provided", {
          type: params.type,
          costUsd: params.costUsd,
        });
        return;
      }
      try {
        const rawJson = params.rawUsageJson === undefined ? null : JSON.stringify(params.rawUsageJson);
        // SELECT-from-source idiom: pull user_id + team_id off the attached
        // run (v1) or session (v2) so we never trust the caller for billing
        // attribution; a v2 turn's team is the paying team its user message
        // recorded at admission, else its sender's paying team now
        // (`turnPayerTeamIdSql`). INSERT returns 0 rows if the lookup misses.
        const result = params.sessionId
          ? await pool.query(
              `INSERT INTO usage_records (
                  session_id, user_id, team_id, type, model,
                  input_tokens, output_tokens,
                  cache_creation_input_tokens, cache_read_input_tokens,
                  cost_usd, cost_usd_source, raw_usage_json,
                  phase, role, runtime_server_id,
                  provider_auth_selection_id, auth_source, funding_source,
                  idempotency_key
               )
               SELECT $1, COALESCE($17::uuid, t.created_by),
                      ${turnPayerTeamIdSql("t", "COALESCE($17::uuid, t.created_by)", "$19::uuid")}, $2, $3,
                      $4, $5,
                      $6, $7,
                      $8, $9, $10::jsonb,
                      $11, $12, $13,
                      $14, $15, $16,
                      $18
               FROM agent_sessions s
               JOIN tasks t ON s.task_id = t.id
               WHERE s.id = $1
               ${idempotency.conflictSql}`,
              [
                params.sessionId,
                params.type,
                params.model,
                params.inputTokens,
                params.outputTokens,
                params.cacheCreationTokens ?? 0,
                params.cacheReadTokens ?? 0,
                params.costUsd,
                params.costUsdSource ?? "local_estimate",
                rawJson,
                params.phase ?? null,
                params.role ?? null,
                params.runtimeServerId ?? null,
                params.providerAuthSelectionId ?? null,
                params.authSource ?? "studio",
                params.fundingSource ?? "studio",
                params.actorUserId ?? null,
                params.idempotencyKey ?? null,
                turnMessageUuid(params.turnMessageId),
              ],
            )
          : await pool.query(
              `INSERT INTO usage_records (
                 run_id, user_id, team_id, type, model,
                 input_tokens, output_tokens,
                 cache_creation_input_tokens, cache_read_input_tokens,
                 cost_usd, cost_usd_source, raw_usage_json,
                 phase, role, idempotency_key
               )
               SELECT $1, t.created_by, t.team_id, $2, $3,
                      $4, $5,
                      $6, $7,
                      $8, $9, $10::jsonb,
                      $11, $12, $13
               FROM runs r
               JOIN tasks t ON r.task_id = t.id
               WHERE r.id = $1
               ${idempotency.conflictSql}`,
              [
                params.runId,
                params.type,
                params.model,
                params.inputTokens,
                params.outputTokens,
                params.cacheCreationTokens ?? 0,
                params.cacheReadTokens ?? 0,
                params.costUsd,
                params.costUsdSource ?? "local_estimate",
                rawJson,
                params.phase ?? null,
                params.role ?? null,
                params.idempotencyKey ?? null,
              ],
            );
        if (result.rowCount === 0) {
          if (params.idempotencyKey) {
            const replay = await pool.query(
              `SELECT 1
                 FROM usage_records
                WHERE idempotency_key = $1
                  AND type = ANY($2::text[])
                LIMIT 1`,
              [params.idempotencyKey, idempotency.types],
            );
            if (replay.rowCount && replay.rowCount > 0) {
              log.debug("Usage replay ignored", {
                sessionId: params.sessionId,
                type: params.type,
                idempotencyKey: params.idempotencyKey,
              });
              return;
            }
            throw new Error("Usage record not inserted: run/session/task not found");
          }
          log.error("Usage record not inserted: run/session/task not found", {
            runId: params.runId,
            sessionId: params.sessionId,
            type: params.type,
            model: params.model,
            costUsd: params.costUsd,
          });
        }
      } catch (err) {
        log.error("Failed to insert usage record", {
          error: String(err),
          runId: params.runId,
          sessionId: params.sessionId,
          type: params.type,
          costUsd: params.costUsd,
        });
        throw err;
      }
    },

    async findStandaloneAudioTranscriptionUsage(
      params: StandaloneAudioTranscriptionUsageKey,
    ): Promise<StandaloneAudioTranscriptionUsage | null> {
      const result = await pool.query<StandaloneAudioTranscriptionUsageRow>(
        `SELECT cost_usd, raw_usage_json
         FROM usage_records
         WHERE type = 'audio_transcription'
           AND user_id = $1
           AND idempotency_key = $2
         LIMIT 1`,
        [params.userId, params.idempotencyKey],
      );
      return parseStandaloneAudioTranscriptionUsage(result.rows[0]);
    },

    async insertStandaloneAudioTranscriptionUsage(
      params: InsertStandaloneAudioTranscriptionUsageParams,
    ): Promise<StandaloneAudioTranscriptionUsage | null> {
      if (!Number.isFinite(params.durationSeconds) || params.durationSeconds < 0) return null;
      if (!Number.isFinite(params.costUsd) || params.costUsd < 0) return null;
      const rawUsageJson = JSON.stringify({
        transcript: params.transcript,
        duration_seconds: params.durationSeconds,
        cost_usd: params.costUsd,
      });
      const result = await pool.query<StandaloneAudioTranscriptionUsageRow>(
        `INSERT INTO usage_records (
           user_id, team_id, type, model, input_tokens, output_tokens,
           cost_usd, cost_usd_source, raw_usage_json, idempotency_key
         )
         VALUES ($1, $2, 'audio_transcription', 'whisper-1', 0, 0,
                 $3, 'local_estimate', $4::jsonb, $5)
         ON CONFLICT (user_id, idempotency_key)
           WHERE type = 'audio_transcription' AND idempotency_key IS NOT NULL
         DO UPDATE SET idempotency_key = usage_records.idempotency_key
         RETURNING cost_usd, raw_usage_json`,
        [params.userId, params.teamId, params.costUsd, rawUsageJson, params.idempotencyKey],
      );
      return parseStandaloneAudioTranscriptionUsage(result.rows[0]);
    },

    async getSummary(filters: UsageFilters): Promise<UsageSummary> {
      const { clause, params } = usageWindowOutsideCursorLedger(filters);

      const result = await pool.query<SummaryRow>(`${summarySql}\n${clause}`, params);

      let previousPeriod: UsageSummary | null = null;

      if (filters.from && filters.to) {
        const fromDate = new Date(filters.from);
        const toDate = new Date(filters.to);
        const durationMs = toDate.getTime() - fromDate.getTime();
        const prevFrom = new Date(fromDate.getTime() - durationMs).toISOString().split("T")[0]!;
        const prevTo = filters.from;

        const prevFilters: UsageFilters = {
          from: prevFrom,
          to: prevTo,
          teamId: filters.teamId,
          userId: filters.userId,
        };
        const { clause: prevClause, params: prevParams } = usageWindowOutsideCursorLedger(prevFilters);

        const prevResult = await pool.query<SummaryRow>(`${summarySql}\n${prevClause}`, prevParams);
        previousPeriod = await applyCursorLedgerToSummary(parseSummaryRow(prevResult.rows[0]!, null), prevFilters);
      }

      return applyCursorLedgerToSummary(parseSummaryRow(result.rows[0]!, previousPeriod), filters);
    },

    async getByUser(filters: UsageFilters): Promise<UserUsage[]> {
      const { clause, params } = buildWhereClause(filters, 0);
      const whereWithUser = clause ? `${clause} AND ur.user_id IS NOT NULL` : "WHERE ur.user_id IS NOT NULL";

      const result = await pool.query<
        TokenSourcesRow & {
          user_id: string;
          email: string;
          name: string | null;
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
      >(
        `SELECT
          ${TOKEN_SOURCE_COUNTS_SQL},
          u.id AS user_id,
          u.email,
          u.name,
          COALESCE(SUM(ur.input_tokens), 0) AS total_input_tokens,
          COALESCE(SUM(ur.output_tokens), 0) AS total_output_tokens,
          COALESCE(SUM(${cost}), 0) AS total_cost_usd,
          COUNT(*) AS total_records,
          ${ATTACHMENT_COUNT_SQL} AS run_count,
          ${usageTypeCostColumnsSql(cost)}
        FROM usage_records ur
        JOIN users u ON ur.user_id = u.id
        ${whereWithUser}
        GROUP BY u.id, u.email, u.name
        ORDER BY total_cost_usd DESC`,
        params,
      );

      return result.rows.map((row) => ({
        ...parseTokenSources(row),
        user_id: row.user_id,
        email: row.email,
        name: row.name,
        total_input_tokens: parseInt(row.total_input_tokens, 10),
        total_output_tokens: parseInt(row.total_output_tokens, 10),
        total_cost_usd: parseFloat(row.total_cost_usd),
        total_records: parseInt(row.total_records, 10),
        run_count: parseInt(row.run_count, 10),
        token_cost_usd: parseFloat(row.token_cost_usd),
        image_gen_cost_usd: parseFloat(row.image_gen_cost_usd),
        video_gen_cost_usd: parseFloat(row.video_gen_cost_usd),
        connector_usage_cost_usd: parseFloat(row.connector_usage_cost_usd),
        other_cost_usd: parseFloat(row.other_cost_usd),
      }));
    },

    async getTeamProfitability(filters: UsageFilters = {}): Promise<TeamProfitability[]> {
      const { sql, params } = buildTeamProfitabilitySql({ from: filters.from, to: filters.to });
      const result = await pool.query<TeamProfitabilityRow>(sql, params);
      return parseTeamProfitabilityRows(result.rows);
    },

    async getByModel(filters: UsageFilters): Promise<ModelUsage[]> {
      const { clause, params } = usageWindowOutsideCursorLedger(filters);

      const result = await pool.query<{
        model: string;
        type: UsageType;
        total_input_tokens: string;
        total_output_tokens: string;
        total_cost_usd: string;
        total_records: string;
      }>(
        `SELECT
          ur.model,
          ur.type,
          COALESCE(SUM(ur.input_tokens), 0) AS total_input_tokens,
          COALESCE(SUM(ur.output_tokens), 0) AS total_output_tokens,
          COALESCE(SUM(${cost}), 0) AS total_cost_usd,
          COUNT(*) AS total_records
        FROM usage_records ur
        ${clause}${clause ? " AND" : " WHERE"} ur.model <> $${params.length + 1}
        GROUP BY ur.model, ur.type
        ORDER BY total_cost_usd DESC`,
        [...params, BROKER_EXCESS_MODEL],
      );

      const models: ModelUsage[] = result.rows.map((row) => ({
        model: row.model,
        type: row.type,
        total_input_tokens: parseInt(row.total_input_tokens, 10),
        total_output_tokens: parseInt(row.total_output_tokens, 10),
        total_cost_usd: parseFloat(row.total_cost_usd),
        total_records: parseInt(row.total_records, 10),
      }));

      // Expand broker-billed excess into the models it actually observed. The
      // thin lane writes one `sandbox/proxy-unattributed` row per sweep (the
      // parser reports $0 by design), which used to swallow the whole thin
      // spend under a single nameless bucket. The observations are kept on the
      // row, or in sandbox_llm_usage for rows swept before that enrichment, so
      // the names are recoverable without a backfill.
      const excess = buildBrokerExcessRecordsSql(clause, params, costColumn, BROKER_EXCESS_MODEL);
      const excessRows = await pool.query<BrokerUsageRecordRow>(excess.sql, excess.params);
      if (excessRows.rows.length > 0) {
        const missing = excessRows.rows
          .filter((row) => !hasBrokerObservations(row.raw_usage_json))
          .map((row) => row.usage_record_id);
        let historical: HistoricalBrokerUsageRow[] = [];
        if (missing.length > 0) {
          const historicalSql = buildHistoricalBrokerUsageSql(missing);
          historical = (await pool.query<HistoricalBrokerUsageRow>(historicalSql.sql, historicalSql.params)).rows;
        }
        const details = assembleBrokerUsageDetails(excessRows.rows, historical);
        for (const row of buildBrokerModelBreakdown(details, BROKER_EXCESS_MODEL)) {
          // A model can also have direct (non-broker) spend in the same window.
          // Merge into that row so the table shows one line per model.
          const existing = models.find((m) => m.model === row.model && m.type === "token");
          if (existing) {
            // Micro-dollar precision, matching the breakdown: rounding the
            // merge to cents would reintroduce the drift it just eliminated.
            existing.total_cost_usd =
              Math.round((existing.total_cost_usd + row.total_cost_usd) * 1_000_000) / 1_000_000;
            existing.total_input_tokens += row.total_input_tokens;
            existing.total_output_tokens += row.total_output_tokens;
            existing.total_records += row.total_records;
            continue;
          }
          models.push({
            model: row.model,
            type: "token",
            total_input_tokens: row.total_input_tokens,
            total_output_tokens: row.total_output_tokens,
            total_cost_usd: row.total_cost_usd,
            total_records: row.total_records,
          });
        }
        models.sort((a, b) => b.total_cost_usd - a.total_cost_usd);
      }

      // Fold in Cursor spend (cursor_usage_events ledger) so Cursor models show
      // their real vendor charge. The window above already dropped Studio's
      // billed Cursor rows for this case; a team/user filter returns null here
      // and keeps those attributable rows instead.
      const cursorSql = costBasis === "provider" ? buildCursorLedgerModelSql(filters, cursorServiceEmail()) : null;
      if (cursorSql) {
        const cursorResult = await pool.query<CursorLedgerModelRow>(cursorSql.sql, cursorSql.params);
        for (const row of cursorResult.rows) {
          models.push({
            model: row.model,
            type: "token",
            total_input_tokens: parseInt(row.total_input_tokens, 10),
            total_output_tokens: parseInt(row.total_output_tokens, 10),
            total_cost_usd: parseFloat(row.total_cost_usd),
            total_records: parseInt(row.total_records, 10),
          });
        }
        models.sort((a, b) => b.total_cost_usd - a.total_cost_usd);
      }

      return models;
    },

    async getByRole(filters: UsageFilters): Promise<RoleUsage[]> {
      const { clause, params } = buildWhereClause(filters, 0);
      const result = await pool.query<{
        role: string;
        total_input_tokens: string;
        total_output_tokens: string;
        total_cost_usd: string;
        total_records: string;
        run_count: string;
      }>(
        `SELECT
          COALESCE(ur.role, 'unassigned') AS role,
          COALESCE(SUM(ur.input_tokens), 0) AS total_input_tokens,
          COALESCE(SUM(ur.output_tokens), 0) AS total_output_tokens,
          COALESCE(SUM(${cost}), 0) AS total_cost_usd,
          COUNT(*) AS total_records,
          ${ATTACHMENT_COUNT_SQL} AS run_count
        FROM usage_records ur
        ${clause}
        GROUP BY COALESCE(ur.role, 'unassigned')
        ORDER BY total_cost_usd DESC`,
        params,
      );

      return result.rows.map((row) => ({
        role: row.role,
        total_input_tokens: parseInt(row.total_input_tokens, 10),
        total_output_tokens: parseInt(row.total_output_tokens, 10),
        total_cost_usd: parseFloat(row.total_cost_usd),
        total_records: parseInt(row.total_records, 10),
        run_count: parseInt(row.run_count, 10),
      }));
    },

    async getByTask(filters: UsageFilters): Promise<TaskUsage[]> {
      const { clause, params } = buildWhereClause(filters, 0);

      const result = await pool.query<{
        task_id: string;
        task_title: string;
        total_input_tokens: string;
        total_output_tokens: string;
        total_cost_usd: string;
        total_records: string;
        run_count: string;
      }>(
        `SELECT
          t.id AS task_id,
          t.title AS task_title,
          COALESCE(SUM(ur.input_tokens), 0) AS total_input_tokens,
          COALESCE(SUM(ur.output_tokens), 0) AS total_output_tokens,
          COALESCE(SUM(${cost}), 0) AS total_cost_usd,
          COUNT(*) AS total_records,
          ${ATTACHMENT_COUNT_SQL} AS run_count
        FROM usage_records ur
        LEFT JOIN runs r ON ur.run_id = r.id
        LEFT JOIN agent_sessions s ON ur.session_id = s.id
        JOIN tasks t ON t.id = COALESCE(r.task_id, s.task_id)
        ${clause}
        GROUP BY t.id, t.title
        ORDER BY total_cost_usd DESC`,
        params,
      );

      return result.rows.map((row) => ({
        task_id: row.task_id,
        task_title: row.task_title,
        total_input_tokens: parseInt(row.total_input_tokens, 10),
        total_output_tokens: parseInt(row.total_output_tokens, 10),
        total_cost_usd: parseFloat(row.total_cost_usd),
        total_records: parseInt(row.total_records, 10),
        run_count: parseInt(row.run_count, 10),
      }));
    },

    async getDaily(filters: UsageFilters): Promise<DailyUsage[]> {
      // Intentionally usage_records-only: Cursor spend is folded into the summary
      // total and the by-model breakdown (the finance-relevant surfaces), but the
      // daily trend and its per-model tooltip stay usage_records-only rather than
      // grow a second date source. Cursor's authoritative total lives in the ledger.
      const { clause, params } = buildWhereClause(filters, 0);

      const result = await pool.query<{
        date: string;
        total_cost_usd: string;
        token_cost_usd: string;
        image_gen_cost_usd: string;
        video_gen_cost_usd: string;
        connector_usage_cost_usd: string;
        other_cost_usd: string;
        total_records: string;
      }>(
        `SELECT
          DATE(ur.recorded_at) AS date,
          COALESCE(SUM(${cost}), 0) AS total_cost_usd,
          ${usageTypeCostColumnsSql(cost)},
          COUNT(*) AS total_records
        FROM usage_records ur
        ${clause}
        GROUP BY DATE(ur.recorded_at)
        ORDER BY date DESC
        LIMIT 90`,
        params,
      );

      const days = result.rows.map((row) => ({
        date: row.date,
        total_cost_usd: parseFloat(row.total_cost_usd),
        token_cost_usd: parseFloat(row.token_cost_usd),
        image_gen_cost_usd: parseFloat(row.image_gen_cost_usd),
        video_gen_cost_usd: parseFloat(row.video_gen_cost_usd),
        connector_usage_cost_usd: parseFloat(row.connector_usage_cost_usd),
        other_cost_usd: parseFloat(row.other_cost_usd),
        total_records: parseInt(row.total_records, 10),
      }));

      const modelBreakdown = buildDailyModelSql(filters, costColumn);
      const modelResult = await pool.query<DailyModelRow>(modelBreakdown.sql, modelBreakdown.params);
      return attachModelsToDaily(days, modelResult.rows);
    },

    async getUserUsageDetail(userId: string, filters: UsageFilters): Promise<UserUsageDetail | null> {
      const identityQuery = buildUserIdentitySql(userId);
      const identityResult = await pool.query<UserIdentityRow>(identityQuery.sql, identityQuery.params);
      const identity = identityResult.rows[0];
      if (!identity) return null;

      const totalsQuery = buildUserUsageTotalsSql(userId, filters);
      const tasksQuery = buildUserUsageTasksSql(userId, filters);
      const runsQuery = buildUserUsageRunsSql(userId, filters);
      const [totalsResult, tasksResult, runsResult] = await Promise.all([
        pool.query<UserUsageTotalsRow>(totalsQuery.sql, totalsQuery.params),
        pool.query<UserUsageTaskRow>(tasksQuery.sql, tasksQuery.params),
        pool.query<UserUsageRunRow>(runsQuery.sql, runsQuery.params),
      ]);

      const totals = totalsResult.rows[0];
      if (!totals) return null;
      return assembleUserUsageDetail(identity, totals, tasksResult.rows, runsResult.rows);
    },

    async getCacheStats(filters: UsageFilters): Promise<CacheStats[]> {
      const { clause, params } = buildWhereClause(filters, 0);
      const where = clause ? `${clause} AND ur.type = 'token'` : "WHERE ur.type = 'token'";

      const result = await pool.query<{
        model: string;
        input_tokens: string;
        cache_read_tokens: string;
        cache_creation_tokens: string;
        output_tokens: string;
      }>(
        `SELECT
          ur.model,
          COALESCE(SUM(ur.input_tokens), 0) AS input_tokens,
          COALESCE(SUM(ur.cache_read_input_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(ur.cache_creation_input_tokens), 0) AS cache_creation_tokens,
          COALESCE(SUM(ur.output_tokens), 0) AS output_tokens
        FROM usage_records ur
        ${where}
        GROUP BY ur.model
        ORDER BY (
          COALESCE(SUM(ur.input_tokens), 0)
          + COALESCE(SUM(ur.cache_read_input_tokens), 0)
          + COALESCE(SUM(ur.cache_creation_input_tokens), 0)
        ) DESC`,
        params,
      );

      return result.rows.map((row) => {
        const input = parseInt(row.input_tokens, 10);
        const read = parseInt(row.cache_read_tokens, 10);
        const create = parseInt(row.cache_creation_tokens, 10);
        const output = parseInt(row.output_tokens, 10);
        const denom = input + read + create;
        return {
          model: row.model,
          input_tokens: input,
          cache_read_tokens: read,
          cache_creation_tokens: create,
          output_tokens: output,
          cache_hit_pct: denom > 0 ? (read / denom) * 100 : 0,
        };
      });
    },

    async getRunUsage(runId: string): Promise<RunUsage | null> {
      const recordsResult = await pool.query<{
        id: string;
        run_id: string | null;
        session_id: string | null;
        user_id: string | null;
        team_id: string | null;
        type: UsageType;
        model: string;
        input_tokens: number;
        output_tokens: number;
        cache_creation_input_tokens: string | number;
        cache_read_input_tokens: string | number;
        cost_usd: string;
        studio_billable_cost_usd: string;
        cost_usd_source: CostUsdSource;
        provider_auth_selection_id: string | null;
        auth_source: UsageAuthSource;
        funding_source: UsageFundingSource;
        reconciled_at: string | null;
        raw_usage_json: unknown | null;
        phase: string | null;
        role: string | null;
        recorded_at: string;
      }>(`SELECT * FROM usage_records WHERE run_id = $1 OR session_id = $1 ORDER BY recorded_at`, [runId]);

      if (recordsResult.rows.length === 0) return null;

      const metaResult = await pool.query<{
        task_id: string | null;
        task_title: string | null;
        user_email: string | null;
      }>(
        `SELECT COALESCE(r.task_id, s.task_id) AS task_id, t.title AS task_title, u.email AS user_email
         FROM (SELECT $1::uuid AS id) requested
         LEFT JOIN runs r ON r.id = requested.id
         LEFT JOIN agent_sessions s ON s.id = requested.id
         LEFT JOIN tasks t ON t.id = COALESCE(r.task_id, s.task_id)
         LEFT JOIN users u ON t.created_by = u.id
         WHERE r.id IS NOT NULL OR s.id IS NOT NULL`,
        [runId],
      );

      const meta = metaResult.rows[0];
      let totalInput = 0;
      let totalOutput = 0;
      let totalCost = 0;
      const records: UsageRecord[] = [];

      for (const row of recordsResult.rows) {
        const costUsd = parseFloat(String(row.cost_usd));
        totalInput += row.input_tokens;
        totalOutput += row.output_tokens;
        totalCost += costUsd;
        const rawJson = row.raw_usage_json;
        records.push({
          id: row.id,
          run_id: row.run_id,
          session_id: row.session_id,
          user_id: row.user_id,
          team_id: row.team_id,
          type: row.type,
          model: row.model,
          input_tokens: row.input_tokens,
          output_tokens: row.output_tokens,
          cache_creation_input_tokens: parseInt(String(row.cache_creation_input_tokens ?? 0), 10),
          cache_read_input_tokens: parseInt(String(row.cache_read_input_tokens ?? 0), 10),
          cost_usd: costUsd,
          studio_billable_cost_usd: parseFloat(String(row.studio_billable_cost_usd)),
          cost_usd_source: row.cost_usd_source,
          provider_auth_selection_id: row.provider_auth_selection_id,
          auth_source: row.auth_source,
          funding_source: row.funding_source,
          reconciled_at: row.reconciled_at ? String(row.reconciled_at) : null,
          raw_usage_json: typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson,
          phase: row.phase,
          role: row.role,
          recorded_at: String(row.recorded_at),
        });
      }

      return {
        run_id: records[0]?.run_id ?? null,
        session_id: records[0]?.session_id ?? null,
        task_id: meta?.task_id ?? null,
        task_title: meta?.task_title ?? null,
        user_email: meta?.user_email ?? null,
        total_input_tokens: totalInput,
        total_output_tokens: totalOutput,
        total_cost_usd: totalCost,
        records,
      };
    },
  };
}
