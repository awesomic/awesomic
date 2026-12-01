import { createHash, randomUUID } from "node:crypto";
import { accountWriteEligibleUserSql } from "@/db/account-write-eligibility.ts";
import type { PgPool } from "@/db/pool.ts";
import type {
  ProviderAccountMoveDirection,
  ProviderAuthSelectionReason,
  ProviderAuthSource,
  ProviderConnectionKind,
  ProviderFundingSource,
  ProviderSubscriptionProvider,
  ProviderSubscriptionStatus,
} from "./provider-subscription-contract.ts";
import {
  PROVIDER_SUBSCRIPTION_ATTENTION_ERROR_CODES,
  ProviderSubscriptionErrorCode,
} from "./provider-subscription-contract.ts";
import {
  normalizeLegacyProviderAccountFailures,
  normalizeLegacyProviderAccountRow,
  PROVIDER_SUBSCRIPTION_COMPATIBLE_LAST_ERROR_SQL,
  PROVIDER_SUBSCRIPTION_COMPATIBLE_STATUS_SQL,
} from "./provider-subscription-legacy-compatibility.ts";

export interface ProviderSubscriptionAccountRow {
  id: string;
  user_id: string;
  provider: ProviderSubscriptionProvider;
  label: string;
  status: ProviderSubscriptionStatus;
  position: number;
  auth_epoch: string;
  credential_version: string;
  risk_ack_version: number;
  last_error_code: string | null;
  connection_kind: ProviderConnectionKind;
  proxy_base_url: string | null;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export type MaskedProviderSubscriptionAccount = Omit<ProviderSubscriptionAccountRow, "user_id">;

type ProviderSubscriptionAccountDatabaseRow = ProviderSubscriptionAccountRow & {
  cleanup_recovery_error_code: string | null;
};

export interface ProviderAuthSelectionRow {
  id: string;
  agent_session_id: string;
  message_id: string;
  provider: ProviderSubscriptionProvider;
  auth_source: ProviderAuthSource;
  actor_user_id_snapshot: string;
  account_id_snapshot: string | null;
  account_label_snapshot: string | null;
  auth_epoch_snapshot: string | null;
  funding_source: ProviderFundingSource;
  selection_reason: ProviderAuthSelectionReason | null;
  created_at: string;
}

export function deriveProviderSubscriptionIdempotentUuid(parts: readonly string[]): string {
  const bytes = Buffer.from(
    createHash("sha256").update("provider-subscription:").update(parts.join("\0")).digest().subarray(0, 16),
  );
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x50, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function maskProviderAccount(
  row: Pick<ProviderSubscriptionAccountRow, keyof MaskedProviderSubscriptionAccount> & {
    cleanup_recovery_error_code?: string | null;
  },
): MaskedProviderSubscriptionAccount {
  const normalized = normalizeLegacyProviderAccountRow(row);
  return {
    id: normalized.id,
    provider: normalized.provider,
    label: normalized.label,
    status: normalized.status,
    position: normalized.position,
    auth_epoch: normalized.auth_epoch,
    credential_version: normalized.credential_version,
    risk_ack_version: normalized.risk_ack_version,
    last_error_code: normalized.last_error_code,
    connection_kind: normalized.connection_kind,
    proxy_base_url: normalized.proxy_base_url,
    created_at: normalized.created_at,
    updated_at: normalized.updated_at,
    last_used_at: normalized.last_used_at,
    revoked_at: normalized.revoked_at,
  };
}

function defaultLabelPrefix(provider: ProviderSubscriptionProvider, connectionKind: ProviderConnectionKind): string {
  const name = provider === "claude" ? "Claude" : "Codex";
  return `${name} ${connectionKind === "custom_proxy" ? "proxy" : "account"}`;
}

export function defaultProviderAccountLabel(
  provider: ProviderSubscriptionProvider,
  number: number,
  connectionKind: ProviderConnectionKind = "subscription",
): string {
  return `${defaultLabelPrefix(provider, connectionKind)} ${number}`;
}

/** Proxies and accounts number independently: "Claude proxy 1" may coexist with "Claude account 1". */
export function nextDefaultProviderAccountNumber(
  provider: ProviderSubscriptionProvider,
  labels: readonly string[],
  connectionKind: ProviderConnectionKind = "subscription",
): number {
  const pattern = new RegExp(`^${defaultLabelPrefix(provider, connectionKind)} ([1-9][0-9]*)$`);
  return (
    labels.reduce((maximum, label) => {
      const match = pattern.exec(label);
      return match?.[1] ? Math.max(maximum, Number(match[1])) : maximum;
    }, 0) + 1
  );
}

export function normalizeAccountPositions<T extends Pick<ProviderSubscriptionAccountRow, "id" | "position">>(
  accounts: readonly T[],
): Array<T & { position: number }> {
  return [...accounts]
    .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
    .map((account, position) => ({ ...account, position }));
}

export function applyRelativeMove<T extends Pick<ProviderSubscriptionAccountRow, "id" | "position">>(
  accounts: readonly T[],
  accountId: string,
  direction: ProviderAccountMoveDirection,
): Array<T & { position: number }> | null {
  const ordered = normalizeAccountPositions(accounts);
  const index = ordered.findIndex((account) => account.id === accountId);
  if (index < 0) return null;
  const target = direction === "up" ? Math.max(0, index - 1) : Math.min(ordered.length - 1, index + 1);
  if (target !== index) {
    const current = ordered[index];
    const adjacent = ordered[target];
    if (current && adjacent) {
      ordered[index] = adjacent;
      ordered[target] = current;
    }
  }
  return ordered.map((account, position) => ({ ...account, position }));
}

/**
 * Ids of the accounts a reorder moved up: a person moving an account above
 * another wants it tried first. A `provider_limit` hint would otherwise keep it
 * behind every other ready account (`compareProviderAuthCandidates`), so the
 * move clears that hint for these accounts and the next turn tries them again.
 */
export function accountIdsMovedUp(
  before: readonly Pick<ProviderSubscriptionAccountRow, "id" | "position">[],
  after: readonly Pick<ProviderSubscriptionAccountRow, "id" | "position">[],
): Set<string> {
  const rankBefore = new Map(normalizeAccountPositions(before).map((account, rank) => [account.id, rank]));
  return new Set(
    after.filter((account) => account.position < (rankBefore.get(account.id) ?? -1)).map((account) => account.id),
  );
}

// The compatibility CASE expressions need no alias: reconnectAccount's eligible CTE exposes only `id`.
function accountColumns(alias?: string): string {
  const q = alias ? `${alias}.` : "";
  return `
  ${q}id, ${q}user_id, ${q}provider, ${q}label, ${PROVIDER_SUBSCRIPTION_COMPATIBLE_STATUS_SQL} AS status, ${q}position, ${q}auth_epoch,
  ${q}credential_version::text, ${q}risk_ack_version,
  ${PROVIDER_SUBSCRIPTION_COMPATIBLE_LAST_ERROR_SQL} AS last_error_code,
  ${q}connection_kind, ${q}proxy_base_url,
  ${q}cleanup_recovery_error_code, ${q}created_at, ${q}updated_at, ${q}last_used_at, ${q}revoked_at`;
}

// main qualified every column with the table name to disambiguate the
// eligibility fence's CTE; that qualifier stays the default here, so the
// shared constant is byte-identical to main's and only the reconnect CTE
// passes its own alias.
const ACCOUNT_COLUMNS = accountColumns("provider_subscription_accounts");

interface ProviderSubscriptionStoreDeps {
  beforeMoveLock?: (accountId: string, direction: ProviderAccountMoveDirection) => Promise<void>;
  beforeMoveCommit?: (accountId: string, direction: ProviderAccountMoveDirection) => Promise<void>;
}

export function createProviderSubscriptionStore(pool: PgPool, deps: ProviderSubscriptionStoreDeps = {}) {
  async function listAccounts(userId: string, provider?: ProviderSubscriptionProvider) {
    await normalizeLegacyProviderAccountFailures(pool, { userId });
    const result = await pool.query<ProviderSubscriptionAccountDatabaseRow>(
      `SELECT ${ACCOUNT_COLUMNS}
       FROM provider_subscription_accounts
       WHERE user_id = $1 AND status <> 'revoked'
         AND ($2::text IS NULL OR provider = $2)
       ORDER BY provider, position, id`,
      [userId, provider ?? null],
    );
    return result.rows.map(maskProviderAccount);
  }

  async function getOwnedAccount(userId: string, accountId: string) {
    await normalizeLegacyProviderAccountFailures(pool, { userId, accountId });
    const result = await pool.query<ProviderSubscriptionAccountDatabaseRow>(
      `SELECT ${ACCOUNT_COLUMNS}
       FROM provider_subscription_accounts
       WHERE id = $1 AND user_id = $2`,
      [accountId, userId],
    );
    return result.rows[0] ? maskProviderAccount(result.rows[0]) : null;
  }

  async function createAccount(input: {
    accountId: string;
    authEpoch: string;
    userId: string;
    provider: ProviderSubscriptionProvider;
    label: string | null;
    encryptedCredentials: string;
    riskAckVersion: number;
    connectionKind?: ProviderConnectionKind;
    proxyBaseUrl?: string | null;
  }) {
    const connectionKind = input.connectionKind ?? "subscription";
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const activeUser = await client.query(accountWriteEligibleUserSql("$1", "update"), [input.userId]);
      if (!activeUser.rows[0]) throw new Error("provider account user is unavailable");
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `${input.userId}:${input.provider}`,
      ]);
      let label = input.label;
      if (label === null) {
        const labels = await client.query<{ label: string }>(
          `SELECT label
           FROM provider_subscription_accounts
           WHERE user_id = $1 AND provider = $2 AND status <> 'revoked'`,
          [input.userId, input.provider],
        );
        label = defaultProviderAccountLabel(
          input.provider,
          nextDefaultProviderAccountNumber(
            input.provider,
            labels.rows.map((account) => account.label),
            connectionKind,
          ),
          connectionKind,
        );
      }
      const result = await client.query<ProviderSubscriptionAccountRow>(
        `INSERT INTO provider_subscription_accounts
           (id, user_id, provider, label, status, position, auth_epoch,
            credential_version, encrypted_credentials, risk_ack_version,
            connection_kind, proxy_base_url)
         SELECT $1, $2, $3, $4, 'ready',
                COALESCE(MAX(position) + 1, 0), $5, 1, $6, $7, $8, $9
         FROM provider_subscription_accounts
         WHERE user_id = $2 AND provider = $3 AND status <> 'revoked'
         ON CONFLICT (id) DO NOTHING
         RETURNING ${ACCOUNT_COLUMNS}`,
        [
          input.accountId,
          input.userId,
          input.provider,
          label,
          input.authEpoch,
          input.encryptedCredentials,
          input.riskAckVersion,
          connectionKind,
          input.proxyBaseUrl ?? null,
        ],
      );
      let created = result.rows[0];
      if (!created) {
        const replay = await client.query<ProviderSubscriptionAccountRow>(
          `SELECT ${ACCOUNT_COLUMNS}
           FROM provider_subscription_accounts
           WHERE id = $1 AND user_id = $2 AND provider = $3`,
          [input.accountId, input.userId, input.provider],
        );
        created = replay.rows[0];
      }
      if (!created) throw new Error("provider account idempotency conflict");
      await client.query("COMMIT");
      return maskProviderAccount(created);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function updateAccount(
    userId: string,
    accountId: string,
    input: { label?: string; status?: Extract<ProviderSubscriptionStatus, "ready" | "disabled"> },
  ) {
    await normalizeLegacyProviderAccountFailures(pool, { userId, accountId });
    const result = await pool.query<ProviderSubscriptionAccountDatabaseRow>(
      `UPDATE provider_subscription_accounts
       SET label = COALESCE($3, label),
           status = COALESCE($4, status),
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2 AND status <> 'revoked'
         AND ($4::text IS NULL OR status IN ('ready', 'disabled'))
         AND (
           $4::text IS NULL
           OR $4 <> 'ready'
           OR last_error_code IS NULL
           OR NOT (last_error_code = ANY($5::text[]))
         )
       RETURNING ${ACCOUNT_COLUMNS}`,
      [accountId, userId, input.label ?? null, input.status ?? null, PROVIDER_SUBSCRIPTION_ATTENTION_ERROR_CODES],
    );
    return result.rows[0] ? maskProviderAccount(result.rows[0]) : null;
  }

  async function moveAccount(userId: string, accountId: string, direction: ProviderAccountMoveDirection) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await normalizeLegacyProviderAccountFailures(client, { userId });
      await deps.beforeMoveLock?.(accountId, direction);
      const owned = await client.query<ProviderSubscriptionAccountDatabaseRow>(
        `SELECT ${ACCOUNT_COLUMNS}
         FROM provider_subscription_accounts
         WHERE user_id = $1
           AND provider = (SELECT provider FROM provider_subscription_accounts WHERE id = $2 AND user_id = $1)
           AND status <> 'revoked'
         ORDER BY position, id
         FOR UPDATE`,
        [userId, accountId],
      );
      const moved = applyRelativeMove(owned.rows, accountId, direction);
      if (!moved) {
        await client.query("ROLLBACK");
        return null;
      }
      const movedUp = accountIdsMovedUp(owned.rows, moved);
      for (const account of moved) {
        await client.query(
          `UPDATE provider_subscription_accounts
              SET position = $1,
                  last_error_code = CASE WHEN $4::boolean AND last_error_code = $5 THEN NULL ELSE last_error_code END,
                  updated_at = NOW()
           WHERE id = $2 AND user_id = $3`,
          [account.position, account.id, userId, movedUp.has(account.id), ProviderSubscriptionErrorCode.ProviderLimit],
        );
      }
      await deps.beforeMoveCommit?.(accountId, direction);
      await client.query("COMMIT");
      return moved.map((account) =>
        maskProviderAccount(
          movedUp.has(account.id) && account.last_error_code === ProviderSubscriptionErrorCode.ProviderLimit
            ? { ...account, last_error_code: null }
            : account,
        ),
      );
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function revokeAccount(userId: string, accountId: string) {
    await normalizeLegacyProviderAccountFailures(pool, { userId, accountId });
    const result = await pool.query<ProviderSubscriptionAccountDatabaseRow>(
      `UPDATE provider_subscription_accounts
       SET status = 'revoked',
           auth_epoch = gen_random_uuid(),
           encrypted_credentials = NULL,
           proxy_base_url = NULL,
           revoked_at = COALESCE(revoked_at, NOW()),
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2 AND status <> 'revoked'
       RETURNING ${ACCOUNT_COLUMNS}`,
      [accountId, userId],
    );
    if (result.rows[0]) return maskProviderAccount(result.rows[0]);
    const existing = await getOwnedAccount(userId, accountId);
    return existing?.status === "revoked" ? existing : null;
  }

  /** Records an acknowledgement; a tab on an older bundle never lowers a newer one already given. */
  async function acknowledgeRisk(userId: string, accountId: string, version: number) {
    await normalizeLegacyProviderAccountFailures(pool, { userId, accountId });
    const result = await pool.query<ProviderSubscriptionAccountDatabaseRow>(
      `UPDATE provider_subscription_accounts
       SET risk_ack_version = GREATEST(risk_ack_version, $3), updated_at = NOW()
       WHERE id = $1 AND user_id = $2 AND status <> 'revoked'
       RETURNING ${ACCOUNT_COLUMNS}`,
      [accountId, userId, version],
    );
    return result.rows[0] ? maskProviderAccount(result.rows[0]) : null;
  }

  async function reconnectAccount(input: {
    userId: string;
    accountId: string;
    authEpoch: string;
    encryptedCredentials: string;
    riskAckVersion: number;
  }) {
    await normalizeLegacyProviderAccountFailures(pool, { userId: input.userId, accountId: input.accountId });
    const result = await pool.query<ProviderSubscriptionAccountDatabaseRow>(
      `WITH eligible AS MATERIALIZED (
         ${accountWriteEligibleUserSql("$2", "update")}
       )
       UPDATE provider_subscription_accounts account
       SET status = 'ready',
           auth_epoch = $5,
           credential_version = 1,
           encrypted_credentials = $3,
           -- A reconnect that finishes after a newer acknowledgement (a slow
           -- validation, a Codex device flow begun on an older tab) never lowers it.
           risk_ack_version = GREATEST(account.risk_ack_version, $4),
           last_error_code = NULL,
           revoked_at = NULL,
           updated_at = NOW()
       FROM eligible
       WHERE account.id = $1
         AND account.user_id = eligible.id
         AND status <> 'revoked'
         AND auth_epoch <> $5
       RETURNING ${accountColumns("account")}`,
      [input.accountId, input.userId, input.encryptedCredentials, input.riskAckVersion, input.authEpoch],
    );
    if (result.rows[0]) return maskProviderAccount(result.rows[0]);
    const existing = await getOwnedAccount(input.userId, input.accountId);
    return existing?.auth_epoch === input.authEpoch ? existing : null;
  }

  async function createOrLoadSelection(
    input: Omit<ProviderAuthSelectionRow, "id" | "created_at">,
  ): Promise<ProviderAuthSelectionRow> {
    const result = await pool.query<ProviderAuthSelectionRow>(
      `WITH eligible AS MATERIALIZED (
         ${accountWriteEligibleUserSql("$6", "share")}
       )
       INSERT INTO provider_auth_selections
         (id, agent_session_id, message_id, provider, auth_source,
          actor_user_id_snapshot, account_id_snapshot, account_label_snapshot,
          auth_epoch_snapshot, funding_source, selection_reason)
       SELECT $1,$2,$3,$4,$5,eligible.id,$7,$8,$9,$10,$11
         FROM eligible
       ON CONFLICT (agent_session_id, message_id) DO NOTHING
       RETURNING *`,
      [
        randomUUID(),
        input.agent_session_id,
        input.message_id,
        input.provider,
        input.auth_source,
        input.actor_user_id_snapshot,
        input.account_id_snapshot,
        input.account_label_snapshot,
        input.auth_epoch_snapshot,
        input.funding_source,
        input.selection_reason,
      ],
    );
    if (result.rows[0]) return result.rows[0];
    const existing = await pool.query<ProviderAuthSelectionRow>(
      `SELECT * FROM provider_auth_selections WHERE agent_session_id = $1 AND message_id = $2`,
      [input.agent_session_id, input.message_id],
    );
    const row = existing.rows[0];
    if (!row) throw new Error("provider auth selection conflict row missing");
    return row;
  }

  return {
    acknowledgeRisk,
    createAccount,
    createOrLoadSelection,
    getOwnedAccount,
    listAccounts,
    moveAccount,
    reconnectAccount,
    revokeAccount,
    updateAccount,
  };
}

export type ProviderSubscriptionStore = ReturnType<typeof createProviderSubscriptionStore>;
