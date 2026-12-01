import type { PgPool } from "@/db/pool.ts";
import {
  PROVIDER_SUBSCRIPTION_ATTENTION_ERROR_CODES,
  ProviderSubscriptionErrorCode,
  type ProviderSubscriptionErrorCode as ProviderSubscriptionErrorCodeValue,
  type ProviderSubscriptionProvider,
  requiredProviderRiskAckVersion,
} from "@/integrations/provider-subscription-contract.ts";
import {
  assertCodexCredentialIdentityUnchanged,
  decryptProviderSubscriptionCredentials,
  encryptProviderSubscriptionCredentials,
  PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
  type ProviderSubscriptionCredentialBundle,
  parseCodexAuthJson,
} from "@/integrations/provider-subscription-crypto.ts";
import {
  normalizeLegacyProviderAccountFailures,
  PROVIDER_SUBSCRIPTION_COMPATIBLE_STATUS_SQL,
} from "@/integrations/provider-subscription-legacy-compatibility.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { ProviderSubscriptionTurnError } from "./errors.ts";

/**
 * Exact members admitted by migration 494's
 * provider_auth_selections_materialization_runtime_kind_check. A new
 * RuntimeBackendKind fails closed until one PR widens that CHECK and this list.
 */
export const MATERIALIZATION_RUNTIME_KINDS = ["host", "vercel", "digitalocean", RUNTIME_PROVIDER_CLOUD_RUNNER] as const;
export type MaterializationRuntimeKind = (typeof MATERIALIZATION_RUNTIME_KINDS)[number];

export function isMaterializationRuntimeKind(kind: string): kind is MaterializationRuntimeKind {
  return MATERIALIZATION_RUNTIME_KINDS.some((candidate) => candidate === kind);
}

interface RuntimeCredentialRow {
  selection_id: string;
  account_id: string;
  actor_user_id: string;
  provider: ProviderSubscriptionProvider;
  auth_epoch: string;
  credential_version: string;
  encrypted_credentials: string;
}

export interface PreparedProviderCredential {
  selectionId: string;
  accountId: string;
  actorUserId: string;
  provider: ProviderSubscriptionProvider;
  authEpoch: string;
  credentialVersion: string;
  materializationGeneration: string;
  credential: ProviderSubscriptionCredentialBundle;
}

export interface PreparedCustomProxyCredential {
  selectionId: string;
  accountId: string;
  actorUserId: string;
  provider: ProviderSubscriptionProvider;
  authEpoch: string;
  baseUrl: string;
  token: string;
}

export type CodexRefreshPersistResult = "unchanged" | "updated" | "conflict";

const RELEASE_MATERIALIZATION_COLUMNS_SQL = `
    materialization_generation = NULL,
    materialization_started_at = NULL,
    materialization_expires_at = NULL,
    cleanup_verified_at = NULL,
    materialization_runtime_kind = NULL,
    materialization_runtime_server_id = NULL,
    materialization_sandbox_name = NULL`;

/** Release every retained provider-auth generation whose persistent runtime is proven deleted. */
export async function releaseMaterializationsForServer(pool: Pick<PgPool, "query">, serverId: string): Promise<void> {
  await pool.query(
    `UPDATE provider_auth_selections
        SET ${RELEASE_MATERIALIZATION_COLUMNS_SQL}
      WHERE materialization_runtime_server_id = $1::text
        AND materialization_generation IS NOT NULL`,
    [serverId],
  );
}

const RUNTIME_CREDENTIAL_SQL = `
  SELECT pas.id AS selection_id,
         psa.id AS account_id,
         psa.user_id AS actor_user_id,
         psa.provider,
         psa.auth_epoch,
         psa.credential_version::text,
         psa.encrypted_credentials
    FROM provider_auth_selections pas
    JOIN provider_subscription_accounts psa
      ON psa.id = pas.account_id_snapshot
     AND psa.user_id = pas.actor_user_id_snapshot
     AND psa.provider = pas.provider
     AND psa.auth_epoch = pas.auth_epoch_snapshot
   WHERE pas.id = $1
     AND pas.auth_source = 'user_subscription'
     AND (${PROVIDER_SUBSCRIPTION_COMPATIBLE_STATUS_SQL}) = 'ready'
     AND psa.risk_ack_version >= $2
     AND psa.encrypted_credentials IS NOT NULL
   FOR UPDATE OF psa`;

const CUSTOM_PROXY_CREDENTIAL_SQL = `
  SELECT pas.id AS selection_id,
         psa.id AS account_id,
         psa.user_id AS actor_user_id,
         psa.provider,
         psa.auth_epoch,
         psa.proxy_base_url,
         psa.encrypted_credentials
    FROM provider_auth_selections pas
    JOIN provider_subscription_accounts psa
      ON psa.id = pas.account_id_snapshot
     AND psa.user_id = pas.actor_user_id_snapshot
     AND psa.provider = pas.provider
     AND psa.auth_epoch = pas.auth_epoch_snapshot
   WHERE pas.id = $1
     AND pas.auth_source = 'custom_proxy'
     AND (${PROVIDER_SUBSCRIPTION_COMPATIBLE_STATUS_SQL}) = 'ready'
     AND psa.risk_ack_version >= $2
     AND psa.encrypted_credentials IS NOT NULL
     AND psa.proxy_base_url IS NOT NULL
   FOR UPDATE OF psa`;

export function providerSubscriptionFailureStatus(code: ProviderSubscriptionErrorCodeValue): {
  status: "ready" | "attention";
  lastErrorCode: ProviderSubscriptionErrorCodeValue;
} {
  const requiresAttention = PROVIDER_SUBSCRIPTION_ATTENTION_ERROR_CODES.some((attentionCode) => attentionCode === code);
  return { status: requiresAttention ? "attention" : "ready", lastErrorCode: code };
}

function codexAuthJsonUnchanged(
  current: Extract<ProviderSubscriptionCredentialBundle, { provider: "codex" }>["auth_json"],
  next: Extract<ProviderSubscriptionCredentialBundle, { provider: "codex" }>["auth_json"],
): boolean {
  return (
    current.auth_mode === next.auth_mode &&
    current.OPENAI_API_KEY === next.OPENAI_API_KEY &&
    current.last_refresh === next.last_refresh &&
    current.tokens.id_token === next.tokens.id_token &&
    current.tokens.access_token === next.tokens.access_token &&
    current.tokens.refresh_token === next.tokens.refresh_token &&
    current.tokens.account_id === next.tokens.account_id
  );
}

export function createProviderAuthRuntimeStore(
  pool: PgPool,
  deps: {
    decrypt?: typeof decryptProviderSubscriptionCredentials;
    encrypt?: typeof encryptProviderSubscriptionCredentials;
    /** Deterministic concurrency seam between best-effort repair and the authoritative locking read. */
    afterLegacyNormalization?: () => void | Promise<void>;
  } = {},
) {
  const decrypt = deps.decrypt ?? decryptProviderSubscriptionCredentials;
  const encrypt = deps.encrypt ?? encryptProviderSubscriptionCredentials;

  async function prepareMaterializationCredential(input: {
    selectionId: string;
    generation: string;
    startedAt: Date;
    expiresAt: Date;
    runtimeKind: MaterializationRuntimeKind;
    runtimeServerId: string | null;
    sandboxName: string | null;
  }): Promise<PreparedProviderCredential> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await normalizeLegacyProviderAccountFailures(client, { selectionId: input.selectionId });
      await deps.afterLegacyNormalization?.();
      // The selection was made for this placement; re-check the acknowledgement
      // the credential needs where it is about to land, under the row lock.
      const result = await client.query<RuntimeCredentialRow>(RUNTIME_CREDENTIAL_SQL, [
        input.selectionId,
        requiredProviderRiskAckVersion(input.runtimeKind),
      ]);
      const row = result.rows[0];
      if (!row) {
        await client.query("ROLLBACK");
        throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.SelectionStale);
      }
      // The compatible SELECT is authoritative under rolling deploys: an old
      // worker may write an obsolete failure status after the first normalization.
      // FOR UPDATE now owns the exact account, so converge storage again before
      // later raw-status CAS writes without another mixed-version race.
      await normalizeLegacyProviderAccountFailures(client, { selectionId: input.selectionId });

      let credential: ProviderSubscriptionCredentialBundle;
      try {
        const decrypted = decrypt(
          {
            userId: row.actor_user_id,
            accountId: row.account_id,
            provider: row.provider,
            authEpoch: row.auth_epoch,
            envelopeVersion: PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
          },
          row.encrypted_credentials,
        );
        // The row was selected as `user_subscription`; a proxy bundle behind it
        // means the account changed kind under the selection, not a bad key.
        if ("kind" in decrypted) throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.SelectionStale);
        credential = decrypted;
      } catch (error) {
        if (error instanceof ProviderSubscriptionTurnError) {
          await client.query("ROLLBACK");
          throw error;
        }
        await client.query(
          `UPDATE provider_subscription_accounts
              SET status = 'attention', last_error_code = $3, updated_at = NOW()
            WHERE id = $1 AND auth_epoch = $2 AND status = 'ready'`,
          [row.account_id, row.auth_epoch, ProviderSubscriptionErrorCode.DecryptFailed],
        );
        await client.query("COMMIT");
        throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.DecryptFailed);
      }

      const lifecycle = await client.query(
        `UPDATE provider_auth_selections
            SET materialization_generation = $2,
                materialization_started_at = $3,
                materialization_expires_at = $4,
                materialization_runtime_kind = $5,
                materialization_runtime_server_id = $6,
                materialization_sandbox_name = $7
          WHERE id = $1 AND auth_source = 'user_subscription'
          RETURNING id`,
        [
          input.selectionId,
          input.generation,
          input.startedAt,
          input.expiresAt,
          input.runtimeKind,
          input.runtimeServerId,
          input.sandboxName,
        ],
      );
      if (lifecycle.rows.length !== 1) {
        await client.query("ROLLBACK");
        throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.SelectionStale);
      }
      const lastUsed = await client.query(
        `UPDATE provider_subscription_accounts
            SET last_used_at = NOW(), updated_at = NOW()
          WHERE id = $1 AND auth_epoch = $2 AND status = 'ready'`,
        [row.account_id, row.auth_epoch],
      );
      if (lastUsed.rowCount !== 1) {
        await client.query("ROLLBACK");
        throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.SelectionStale);
      }
      await client.query("COMMIT");
      return {
        selectionId: row.selection_id,
        accountId: row.account_id,
        actorUserId: row.actor_user_id,
        provider: row.provider,
        authEpoch: row.auth_epoch,
        credentialVersion: row.credential_version,
        materializationGeneration: input.generation,
        credential,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Custom proxy turns never write anything to disk, so there is no
   * materialization lifecycle: lock the account, decrypt, bump `last_used_at`.
   */
  async function prepareCustomProxyCredential(input: {
    selectionId: string;
    /** Where the proxy token is about to land; decides the acknowledgement it needs. */
    runtimeKind: RuntimeBackendKind;
  }): Promise<PreparedCustomProxyCredential> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<Omit<RuntimeCredentialRow, "credential_version"> & { proxy_base_url: string }>(
        CUSTOM_PROXY_CREDENTIAL_SQL,
        [input.selectionId, requiredProviderRiskAckVersion(input.runtimeKind)],
      );
      const row = result.rows[0];
      if (!row) {
        await client.query("ROLLBACK");
        throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.SelectionStale);
      }
      let token: string;
      try {
        const decrypted = decrypt(
          {
            userId: row.actor_user_id,
            accountId: row.account_id,
            provider: row.provider,
            authEpoch: row.auth_epoch,
            envelopeVersion: PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
          },
          row.encrypted_credentials,
        );
        // A subscription bundle behind a proxy selection means the account
        // changed kind under the selection, not a bad key.
        if (!("kind" in decrypted) || decrypted.kind !== "custom_proxy") {
          throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.SelectionStale);
        }
        token = decrypted.token;
      } catch (error) {
        if (error instanceof ProviderSubscriptionTurnError) {
          await client.query("ROLLBACK");
          throw error;
        }
        await client.query(
          `UPDATE provider_subscription_accounts
              SET status = 'attention', last_error_code = $3, updated_at = NOW()
            WHERE id = $1 AND auth_epoch = $2 AND status = 'ready'`,
          [row.account_id, row.auth_epoch, ProviderSubscriptionErrorCode.DecryptFailed],
        );
        await client.query("COMMIT");
        throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.DecryptFailed);
      }
      const lastUsed = await client.query(
        `UPDATE provider_subscription_accounts
            SET last_used_at = NOW(), updated_at = NOW()
          WHERE id = $1 AND auth_epoch = $2 AND status = 'ready'`,
        [row.account_id, row.auth_epoch],
      );
      if (lastUsed.rowCount !== 1) {
        await client.query("ROLLBACK");
        throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.SelectionStale);
      }
      await client.query("COMMIT");
      return {
        selectionId: row.selection_id,
        accountId: row.account_id,
        actorUserId: row.actor_user_id,
        provider: row.provider,
        authEpoch: row.auth_epoch,
        baseUrl: row.proxy_base_url,
        token,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function persistCodexRefresh(input: {
    prepared: PreparedProviderCredential;
    nextAuthJson: unknown;
  }): Promise<CodexRefreshPersistResult> {
    if (input.prepared.provider !== "codex" || input.prepared.credential.provider !== "codex") return "unchanged";
    const next = parseCodexAuthJson(input.nextAuthJson);
    assertCodexCredentialIdentityUnchanged(input.prepared.credential.auth_json, next);
    if (codexAuthJsonUnchanged(input.prepared.credential.auth_json, next)) return "unchanged";
    const encrypted = encrypt(
      {
        userId: input.prepared.actorUserId,
        accountId: input.prepared.accountId,
        provider: "codex",
        authEpoch: input.prepared.authEpoch,
        envelopeVersion: PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
      },
      { bundle_version: PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION, provider: "codex", auth_json: next },
    );
    // A disabled account still keeps the login its own turn refreshed, or
    // re-enabling it would replay a spent refresh token. Disconnect revokes
    // and rotates the epoch, so a revoked account never takes one back.
    const result = await pool.query(
      `UPDATE provider_subscription_accounts
          SET encrypted_credentials = $4,
              credential_version = credential_version + 1,
              last_error_code = CASE WHEN status = 'ready' THEN NULL ELSE last_error_code END,
              updated_at = NOW()
        WHERE id = $1 AND auth_epoch = $2 AND credential_version = $3 AND status <> 'revoked'`,
      [input.prepared.accountId, input.prepared.authEpoch, input.prepared.credentialVersion, encrypted],
    );
    return result.rowCount === 1 ? "updated" : "conflict";
  }

  async function releaseMaterialization(input: { selectionId: string; generation: string }): Promise<void> {
    await pool.query(
      `UPDATE provider_auth_selections
          SET ${RELEASE_MATERIALIZATION_COLUMNS_SQL}
        WHERE id = $1
          AND materialization_generation = $2`,
      [input.selectionId, input.generation],
    );
  }

  async function recordFailure(input: {
    accountId: string;
    authEpoch: string;
    code: ProviderSubscriptionErrorCodeValue;
  }): Promise<boolean> {
    const mapping = providerSubscriptionFailureStatus(input.code);
    const result = await pool.query(
      `UPDATE provider_subscription_accounts
          SET status = CASE WHEN status = 'disabled' THEN 'disabled' ELSE $3 END,
              last_error_code = $4,
              updated_at = NOW()
        WHERE id = $1 AND auth_epoch = $2 AND status <> 'revoked'
          AND ($3 = 'attention' OR last_error_code IS NULL OR NOT (last_error_code = ANY($5::text[])))
        RETURNING id`,
      [
        input.accountId,
        input.authEpoch,
        mapping.status,
        mapping.lastErrorCode,
        PROVIDER_SUBSCRIPTION_ATTENTION_ERROR_CODES,
      ],
    );
    return result.rows.length === 1;
  }

  async function recordSuccess(input: { accountId: string; authEpoch: string }): Promise<void> {
    await pool.query(
      `UPDATE provider_subscription_accounts
          SET last_error_code = NULL, updated_at = NOW()
        WHERE id = $1
          AND auth_epoch = $2
          AND status IN ('ready', 'disabled')
          AND last_error_code = ANY($3::text[])`,
      [
        input.accountId,
        input.authEpoch,
        [
          ProviderSubscriptionErrorCode.ProviderLimit,
          ProviderSubscriptionErrorCode.MaterializeFailed,
          ProviderSubscriptionErrorCode.AuthExpired,
        ],
      ],
    );
  }

  return {
    persistCodexRefresh,
    prepareCustomProxyCredential,
    prepareMaterializationCredential,
    recordFailure,
    recordSuccess,
    releaseMaterialization,
  };
}

export type ProviderAuthRuntimeStore = ReturnType<typeof createProviderAuthRuntimeStore>;
