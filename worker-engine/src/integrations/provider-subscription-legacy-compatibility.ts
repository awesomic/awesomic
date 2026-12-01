import type { PgPool } from "@/db/pool.ts";
import {
  PROVIDER_SUBSCRIPTION_ATTENTION_ERROR_CODES,
  ProviderSubscriptionErrorCode,
  type ProviderSubscriptionStatus,
} from "./provider-subscription-contract.ts";

const LEGACY_CLEANUP_FAILURE_CODE = "cleanup_failed";
const ATTENTION_ERROR_SQL_LIST = PROVIDER_SUBSCRIPTION_ATTENTION_ERROR_CODES.map((code) => `'${code}'`).join(", ");
const FUNCTIONAL_ERROR_CODES = Object.values(ProviderSubscriptionErrorCode);
const FUNCTIONAL_ERROR_CODE_SET = new Set<string>(FUNCTIONAL_ERROR_CODES);
const FUNCTIONAL_ERROR_SQL_LIST = FUNCTIONAL_ERROR_CODES.map((code) => `'${code}'`).join(", ");
// Codes older workers parked in `attention` that never meant the saved credential was unusable.
const READY_HINT_ERROR_CODES = [
  ProviderSubscriptionErrorCode.MaterializeFailed,
  ProviderSubscriptionErrorCode.AuthExpired,
] as const;
const READY_HINT_ERROR_SQL_LIST = READY_HINT_ERROR_CODES.map((code) => `'${code}'`).join(", ");

export const PROVIDER_SUBSCRIPTION_COMPATIBLE_STATUS_SQL = `CASE
  WHEN last_error_code = '${LEGACY_CLEANUP_FAILURE_CODE}' THEN CASE
    WHEN status IN ('disabled', 'revoked') THEN status
    WHEN cleanup_recovery_error_code IN (${ATTENTION_ERROR_SQL_LIST}) THEN 'attention'
    ELSE 'ready'
  END
  WHEN status = 'attention' AND last_error_code IN (${READY_HINT_ERROR_SQL_LIST}) THEN 'ready'
  ELSE status
END`;

export const PROVIDER_SUBSCRIPTION_COMPATIBLE_LAST_ERROR_SQL = `CASE
  WHEN last_error_code = '${LEGACY_CLEANUP_FAILURE_CODE}'
   AND cleanup_recovery_error_code IN (${FUNCTIONAL_ERROR_SQL_LIST})
  THEN cleanup_recovery_error_code
  WHEN last_error_code = '${LEGACY_CLEANUP_FAILURE_CODE}' THEN NULL
  ELSE last_error_code
END`;

type ProviderSubscriptionQueryable = Pick<PgPool, "query">;

type LegacyAccountRow = {
  status: ProviderSubscriptionStatus;
  last_error_code: string | null;
  cleanup_recovery_error_code?: string | null;
};

type LegacyAccountScope =
  | { userId: string; accountId?: string; selectionId?: never }
  | { selectionId: string; userId?: never; accountId?: never };

function isAttentionError(code: string | null | undefined): boolean {
  return PROVIDER_SUBSCRIPTION_ATTENTION_ERROR_CODES.some((candidate) => candidate === code);
}

function isReadyHintError(code: string | null | undefined): boolean {
  return READY_HINT_ERROR_CODES.some((candidate) => candidate === code);
}

function isFunctionalError(code: string | null | undefined): boolean {
  return typeof code === "string" && FUNCTIONAL_ERROR_CODE_SET.has(code);
}

export function normalizeLegacyProviderAccountRow<T extends LegacyAccountRow>(row: T): T {
  // Older workers treated a Studio setup error or one refused sign-in as evidence of invalid credentials.
  if (row.status === "attention" && isReadyHintError(row.last_error_code)) {
    return { ...row, status: "ready" };
  }
  if (row.last_error_code !== LEGACY_CLEANUP_FAILURE_CODE) return row;
  const retainedError = isFunctionalError(row.cleanup_recovery_error_code) ? row.cleanup_recovery_error_code : null;
  const status =
    row.status === "disabled" || row.status === "revoked"
      ? row.status
      : isAttentionError(retainedError)
        ? "attention"
        : "ready";
  return {
    ...row,
    status,
    last_error_code: retainedError,
    cleanup_recovery_error_code: null,
  };
}

export async function normalizeLegacyProviderAccountFailures(
  queryable: ProviderSubscriptionQueryable,
  scope: LegacyAccountScope,
): Promise<number> {
  const predicate =
    "userId" in scope
      ? scope.accountId
        ? "account.user_id = $1 AND account.id = $4"
        : "account.user_id = $1"
      : `EXISTS (
             SELECT 1
               FROM provider_auth_selections selection
              WHERE selection.id = $1
                AND selection.account_id_snapshot = account.id
                AND selection.actor_user_id_snapshot = account.user_id
                AND selection.provider = account.provider
                AND selection.auth_epoch_snapshot = account.auth_epoch
           )`;
  const scopeId = "userId" in scope ? scope.userId : scope.selectionId;
  const params: unknown[] = [scopeId, PROVIDER_SUBSCRIPTION_ATTENTION_ERROR_CODES, FUNCTIONAL_ERROR_CODES];
  if ("userId" in scope && scope.accountId) params.push(scope.accountId);
  const result = await queryable.query(
    `UPDATE provider_subscription_accounts account
        SET status = CASE
              WHEN last_error_code IN (${READY_HINT_ERROR_SQL_LIST}) THEN 'ready'
              WHEN status IN ('disabled', 'revoked') THEN status
              WHEN cleanup_recovery_error_code = ANY($2::text[]) THEN 'attention'
              ELSE 'ready'
            END,
            last_error_code = CASE
              WHEN last_error_code IN (${READY_HINT_ERROR_SQL_LIST}) THEN last_error_code
              WHEN cleanup_recovery_error_code = ANY($3::text[])
              THEN cleanup_recovery_error_code
              ELSE NULL
            END,
            cleanup_recovery_error_code = NULL,
            updated_at = NOW()
      WHERE (last_error_code = '${LEGACY_CLEANUP_FAILURE_CODE}'
             OR (status = 'attention' AND last_error_code IN (${READY_HINT_ERROR_SQL_LIST})))
        AND ${predicate}`,
    params,
  );
  return result.rowCount ?? 0;
}
