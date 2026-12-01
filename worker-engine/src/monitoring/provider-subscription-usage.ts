import type { PgPool } from "@/db/pool.ts";
import { TOKEN_USAGE_MESSAGE_ID_FIELD } from "@/monitoring/token-usage-attempt.ts";

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;

export const PROVIDER_SUBSCRIPTION_USAGE_WINDOWS = ["24h", "7d", "30d"] as const;
export type ProviderSubscriptionUsageWindow = (typeof PROVIDER_SUBSCRIPTION_USAGE_WINDOWS)[number];

export interface ProviderSubscriptionUsageRow {
  account_id: string;
  usage_window: ProviderSubscriptionUsageWindow;
  turns: string | number;
  input_tokens: string | number;
  output_tokens: string | number;
  models: string[] | null;
  last_used_at: string | Date | null;
  studio_credits_saved_usd: string | number;
}

export interface ProviderSubscriptionUsageMetrics {
  turns: number;
  input_tokens: number;
  output_tokens: number;
  models: string[];
  last_used_at: string | null;
  studio_credits_saved_usd: number;
}

export interface ProviderSubscriptionAccountUsage {
  account_id: string;
  windows: Record<ProviderSubscriptionUsageWindow, ProviderSubscriptionUsageMetrics>;
}

export interface ProviderSubscriptionUsageResponse {
  as_of: string;
  accounts: ProviderSubscriptionAccountUsage[];
}

function invalid(field: string): Error {
  return new Error(`Invalid provider subscription usage ${field}`);
}

function nonnegativeNumber(value: string | number, field: string, integer = false): number {
  if (typeof value !== "string" && typeof value !== "number") throw invalid(field);
  if (typeof value === "string" && value.trim().length === 0) throw invalid(field);
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || (integer && !Number.isInteger(parsed))) throw invalid(field);
  return parsed;
}

function isoTimestamp(value: string | Date | null, field: string): string | null {
  if (value === null) return null;
  if (!(typeof value === "string" || value instanceof Date)) throw invalid(field);
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw invalid(field);
  return date.toISOString();
}

function metrics(row: ProviderSubscriptionUsageRow): ProviderSubscriptionUsageMetrics {
  if (!Array.isArray(row.models) || row.models.some((model) => typeof model !== "string" || model.length === 0)) {
    throw invalid("models");
  }
  return {
    turns: nonnegativeNumber(row.turns, "turns", true),
    input_tokens: nonnegativeNumber(row.input_tokens, "input_tokens", true),
    output_tokens: nonnegativeNumber(row.output_tokens, "output_tokens", true),
    models: [...new Set(row.models)].sort(),
    last_used_at: isoTimestamp(row.last_used_at, "last_used_at"),
    studio_credits_saved_usd: nonnegativeNumber(row.studio_credits_saved_usd, "studio_credits_saved_usd"),
  };
}

export function parseProviderSubscriptionUsageRows(
  rows: ProviderSubscriptionUsageRow[],
  asOf: Date,
): ProviderSubscriptionUsageResponse {
  if (Number.isNaN(asOf.getTime())) throw invalid("as_of");
  const accounts = new Map<string, ProviderSubscriptionAccountUsage>();
  for (const row of rows) {
    if (typeof row.account_id !== "string" || row.account_id.length === 0) throw invalid("account_id");
    if (!PROVIDER_SUBSCRIPTION_USAGE_WINDOWS.includes(row.usage_window)) throw invalid("window");
    const existing = accounts.get(row.account_id) ?? {
      account_id: row.account_id,
      windows: {} as Record<ProviderSubscriptionUsageWindow, ProviderSubscriptionUsageMetrics>,
    };
    if (Object.hasOwn(existing.windows, row.usage_window)) {
      throw new Error(`Duplicate provider subscription usage window: ${row.account_id}/${row.usage_window}`);
    }
    existing.windows[row.usage_window] = metrics(row);
    accounts.set(row.account_id, existing);
  }
  for (const account of accounts.values()) {
    const missing = PROVIDER_SUBSCRIPTION_USAGE_WINDOWS.find((window) => !Object.hasOwn(account.windows, window));
    if (missing) throw new Error(`Missing provider subscription usage window: ${account.account_id}/${missing}`);
  }
  return {
    as_of: asOf.toISOString(),
    accounts: [...accounts.values()].sort((left, right) => left.account_id.localeCompare(right.account_id)),
  };
}

export async function loadProviderSubscriptionUsage(
  pool: Pick<PgPool, "query">,
  ownerUserId: string,
  asOf: Date = new Date(),
): Promise<ProviderSubscriptionUsageResponse> {
  const start24h = new Date(asOf.getTime() - DAY_MS);
  const start7d = new Date(asOf.getTime() - 7 * DAY_MS);
  const start30d = new Date(asOf.getTime() - 30 * DAY_MS);
  const result = await pool.query<ProviderSubscriptionUsageRow>(
    `WITH current_accounts AS (
       SELECT account.id
         FROM provider_subscription_accounts account
        WHERE account.user_id = $1
          AND account.status <> 'revoked'
          AND account.revoked_at IS NULL
     ),
     personal_usage AS (
       SELECT selection.account_id_snapshot AS account_id,
              -- One turn per root message: a sub-agent's row has its own selection but names its turn's message.
              COALESCE(usage.raw_usage_json->>'${TOKEN_USAGE_MESSAGE_ID_FIELD}', usage.provider_auth_selection_id::text) AS turn_key,
              usage.input_tokens,
              usage.output_tokens,
              usage.model,
              usage.cost_usd,
              usage.recorded_at
         FROM usage_records usage
         JOIN provider_auth_selections selection
           ON selection.id = usage.provider_auth_selection_id
          AND selection.actor_user_id_snapshot = $1
          AND selection.auth_source IN ('user_subscription', 'custom_proxy')
          AND selection.funding_source = 'personal_subscription'
        WHERE usage.user_id = $1
          AND usage.type = 'token'
          AND usage.auth_source = selection.auth_source
          AND usage.funding_source = 'personal_subscription'
          AND usage.recorded_at >= $4
          AND usage.recorded_at < $5
     ),
     windows(usage_window, starts_at) AS (
       VALUES ('24h'::text, $2::timestamptz),
              ('7d'::text, $3::timestamptz),
              ('30d'::text, $4::timestamptz)
     )
     SELECT account.id AS account_id,
            windows.usage_window,
            COUNT(DISTINCT personal_usage.turn_key)::text AS turns,
            COALESCE(SUM(personal_usage.input_tokens), 0)::text AS input_tokens,
            COALESCE(SUM(personal_usage.output_tokens), 0)::text AS output_tokens,
            COALESCE(
              ARRAY_AGG(DISTINCT personal_usage.model ORDER BY personal_usage.model)
                FILTER (WHERE personal_usage.model IS NOT NULL),
              ARRAY[]::text[]
            ) AS models,
            MAX(personal_usage.recorded_at) AS last_used_at,
            COALESCE(SUM(personal_usage.cost_usd), 0)::text AS studio_credits_saved_usd
       FROM current_accounts account
       CROSS JOIN windows
       LEFT JOIN personal_usage
         ON personal_usage.account_id = account.id
        AND personal_usage.recorded_at >= windows.starts_at
        AND personal_usage.recorded_at < $5
      GROUP BY account.id, windows.usage_window, windows.starts_at
      ORDER BY account.id, windows.starts_at DESC`,
    [ownerUserId, start24h, start7d, start30d, asOf],
  );
  return parseProviderSubscriptionUsageRows(result.rows, asOf);
}
