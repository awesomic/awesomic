import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import type { CodexAccountLock } from "@/agent/provider-auth/codex-account-lock.ts";
import type { PgPool } from "@/db/pool.ts";
import { NotFoundError } from "@/shared/errors.ts";
import type { ProviderAuthHostLease } from "./claude-subscription-validation.ts";
import { createClaudeUsageSnapshotStore } from "./claude-usage-snapshot.ts";
import { type CodexRateLimitsReader, CodexRateLimitsTeardownError } from "./codex-rate-limits.ts";
import {
  isProviderRateLimitWindow,
  PROVIDER_SUBSCRIPTION_MIN_RISK_ACK_VERSION,
  type ProviderConnectionKind,
  type ProviderRateLimitWindow,
  type ProviderSubscriptionProvider,
} from "./provider-subscription-contract.ts";
import {
  assertCodexCredentialIdentityUnchanged,
  type CodexChatGptAuthJson,
  decryptProviderSubscriptionCredentials,
  encryptProviderSubscriptionCredentials,
  PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
  parseCodexAuthJson,
} from "./provider-subscription-crypto.ts";

export const PROVIDER_REMAINING_USAGE_CACHE_TTL_MS = 60_000;
const CACHE_PREFIX = "provider-subscription:remaining-usage";

/**
 * `available`: windows to show. `not_observed`: a Claude subscription whose
 * usage no turn has reported yet (Claude shows it only to its own client,
 * mid-turn). `unavailable`: no usage can be shown for this account right now.
 */
export const PROVIDER_REMAINING_USAGE_AVAILABILITIES = ["available", "not_observed", "unavailable"] as const;
export type ProviderRemainingUsageAvailability = (typeof PROVIDER_REMAINING_USAGE_AVAILABILITIES)[number];

export type ProviderRemainingUsageResponse = {
  account_id: string;
  provider: ProviderSubscriptionProvider;
  availability: ProviderRemainingUsageAvailability;
  primary: ProviderRateLimitWindow | null;
  secondary: ProviderRateLimitWindow | null;
  /** When the shown usage was last reported by a turn (Claude); null when it was read live (Codex) or there is none. */
  observed_at: string | null;
};

interface OwnedAccount {
  accountId: string;
  ownerUserId: string;
  provider: ProviderSubscriptionProvider;
  connectionKind: ProviderConnectionKind;
  status: "ready" | "attention" | "disabled";
  authEpoch: string;
}

interface LoadedCredential {
  accountId: string;
  ownerUserId: string;
  authEpoch: string;
  credentialVersion: string;
  authJson: CodexChatGptAuthJson;
}

interface RemainingUsageSource {
  loadOwnedAccount(userId: string, accountId: string): Promise<OwnedAccount | null>;
  loadCredential(userId: string, accountId: string, authEpoch: string): Promise<LoadedCredential | null>;
  persistRefresh(
    input: LoadedCredential & { nextAuthJson: CodexChatGptAuthJson },
  ): Promise<"unchanged" | "updated" | "conflict">;
}

interface CacheRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, px: "PX", ttlMs: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

interface AccountRow {
  id: string;
  user_id: string;
  provider: ProviderSubscriptionProvider;
  status: "ready" | "attention" | "disabled";
  auth_epoch: string;
}

interface OwnedAccountRow extends AccountRow {
  connection_kind: ProviderConnectionKind;
}

interface CredentialRow extends AccountRow {
  credential_version: string;
  encrypted_credentials: string;
}

export function createProviderRemainingUsageSource(pool: Pick<PgPool, "query">): RemainingUsageSource {
  async function loadOwnedAccount(userId: string, accountId: string): Promise<OwnedAccount | null> {
    const result = await pool.query<OwnedAccountRow>(
      `SELECT id, user_id, provider, status, auth_epoch, connection_kind
         FROM provider_subscription_accounts
        WHERE id = $1 AND user_id = $2 AND status <> 'revoked'`,
      [accountId, userId],
    );
    const row = result.rows[0];
    return row
      ? {
          accountId: row.id,
          ownerUserId: row.user_id,
          provider: row.provider,
          connectionKind: row.connection_kind,
          status: row.status,
          authEpoch: row.auth_epoch,
        }
      : null;
  }

  async function loadCredential(
    userId: string,
    accountId: string,
    authEpoch: string,
  ): Promise<LoadedCredential | null> {
    const result = await pool.query<CredentialRow>(
      `SELECT id, user_id, provider, status, auth_epoch, credential_version::text, encrypted_credentials
         FROM provider_subscription_accounts
        WHERE id = $1
          AND user_id = $2
          AND auth_epoch = $3
          AND provider = 'codex'
          AND status = 'ready'
          AND risk_ack_version >= $4
          AND encrypted_credentials IS NOT NULL`,
      // A usage read is not a turn and lands nowhere persistent: the floor every placement accepts.
      [accountId, userId, authEpoch, PROVIDER_SUBSCRIPTION_MIN_RISK_ACK_VERSION],
    );
    const row = result.rows[0];
    if (!row) return null;
    const credential = decryptProviderSubscriptionCredentials(
      {
        userId: row.user_id,
        accountId: row.id,
        provider: "codex",
        authEpoch: row.auth_epoch,
        envelopeVersion: PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
      },
      row.encrypted_credentials,
    );
    // A custom-proxy connection has no ChatGPT session to read usage from.
    if ("kind" in credential || credential.provider !== "codex") return null;
    return {
      accountId: row.id,
      ownerUserId: row.user_id,
      authEpoch: row.auth_epoch,
      credentialVersion: row.credential_version,
      authJson: credential.auth_json,
    };
  }

  async function persistRefresh(
    input: LoadedCredential & { nextAuthJson: CodexChatGptAuthJson },
  ): Promise<"unchanged" | "updated" | "conflict"> {
    const next = parseCodexAuthJson(input.nextAuthJson);
    assertCodexCredentialIdentityUnchanged(input.authJson, next);
    if (JSON.stringify(input.authJson) === JSON.stringify(next)) return "unchanged";
    const encrypted = encryptProviderSubscriptionCredentials(
      {
        userId: input.ownerUserId,
        accountId: input.accountId,
        provider: "codex",
        authEpoch: input.authEpoch,
        envelopeVersion: PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
      },
      { bundle_version: PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION, provider: "codex", auth_json: next },
    );
    const result = await pool.query(
      `UPDATE provider_subscription_accounts
          SET encrypted_credentials = $5,
              credential_version = credential_version + 1,
              last_error_code = CASE WHEN status = 'ready' THEN NULL ELSE last_error_code END,
              updated_at = NOW()
        WHERE id = $1
          AND user_id = $2
          AND auth_epoch = $3
          AND credential_version = $4
          AND status <> 'revoked'`,
      [input.accountId, input.ownerUserId, input.authEpoch, input.credentialVersion, encrypted],
    );
    return result.rowCount === 1 ? "updated" : "conflict";
  }

  return { loadOwnedAccount, loadCredential, persistRefresh };
}

function cacheKey(userId: string, accountId: string, authEpoch: string): string {
  return `${CACHE_PREFIX}:${userId}:${accountId}:${authEpoch}`;
}

function unavailable(account: OwnedAccount): ProviderRemainingUsageResponse {
  return {
    account_id: account.accountId,
    provider: account.provider,
    availability: "unavailable",
    primary: null,
    secondary: null,
    observed_at: null,
  };
}

function parseCached(value: string, account: OwnedAccount): ProviderRemainingUsageResponse | null {
  try {
    const parsed = JSON.parse(value) as Partial<ProviderRemainingUsageResponse>;
    if (
      parsed.account_id !== account.accountId ||
      parsed.provider !== "codex" ||
      parsed.availability !== "available" ||
      (parsed.primary != null && !isProviderRateLimitWindow(parsed.primary)) ||
      (parsed.secondary != null && !isProviderRateLimitWindow(parsed.secondary))
    ) {
      return null;
    }
    return {
      account_id: account.accountId,
      provider: "codex",
      availability: "available",
      primary: parsed.primary ?? null,
      secondary: parsed.secondary ?? null,
      observed_at: null,
    };
  } catch {
    return null;
  }
}

export function createProviderRemainingUsageService(input: {
  redis: CacheRedis | Pick<Redis, "get" | "set" | "del">;
  source: RemainingUsageSource;
  reader: Pick<CodexRateLimitsReader, "read">;
  acquireHostLease: () => Promise<ProviderAuthHostLease>;
  codexLock: Pick<CodexAccountLock, "acquireOperation">;
  cacheTtlMs?: number;
}) {
  const redis = input.redis as CacheRedis;
  const claudeUsageSnapshots = createClaudeUsageSnapshotStore(redis);
  const cacheTtlMs = input.cacheTtlMs ?? PROVIDER_REMAINING_USAGE_CACHE_TTL_MS;
  const inFlight = new Map<string, Promise<ProviderRemainingUsageResponse>>();
  let blockedTeardown: {
    retry: () => Promise<void>;
    hostLease: ProviderAuthHostLease;
    accountLease: { release(): Promise<void> };
  } | null = null;
  let blockedTeardownRecovery: Promise<void> | null = null;

  async function recoverBlockedTeardown(): Promise<void> {
    if (!blockedTeardown) return;
    if (blockedTeardownRecovery) return blockedTeardownRecovery;
    const retained = blockedTeardown;
    blockedTeardownRecovery = (async () => {
      await retained.retry();
      await retained.accountLease.release();
      await retained.hostLease.release();
      if (blockedTeardown === retained) blockedTeardown = null;
    })().finally(() => {
      blockedTeardownRecovery = null;
    });
    return blockedTeardownRecovery;
  }

  /** The last usage a Claude subscription turn reported for this connection. */
  async function claudeUsage(account: OwnedAccount): Promise<ProviderRemainingUsageResponse> {
    // A custom proxy is not a Claude subscription: no turn reports its usage.
    if (account.connectionKind !== "subscription") return unavailable(account);
    let snapshot: Awaited<ReturnType<typeof claudeUsageSnapshots.read>>;
    try {
      snapshot = await claudeUsageSnapshots.read({
        userId: account.ownerUserId,
        accountId: account.accountId,
        authEpoch: account.authEpoch,
      });
    } catch {
      return unavailable(account);
    }
    return {
      account_id: account.accountId,
      provider: "claude",
      availability: snapshot ? "available" : "not_observed",
      primary: snapshot?.primary ?? null,
      secondary: snapshot?.secondary ?? null,
      observed_at: snapshot?.observed_at ?? null,
    };
  }

  async function get(userId: string, accountId: string): Promise<ProviderRemainingUsageResponse> {
    const account = await input.source.loadOwnedAccount(userId, accountId);
    if (!account) throw new NotFoundError("provider account", accountId);
    if (account.status !== "ready") return unavailable(account);
    if (account.provider === "claude") return claudeUsage(account);
    if (blockedTeardown) {
      await recoverBlockedTeardown().catch(() => undefined);
      if (blockedTeardown) return unavailable(account);
    }
    const key = cacheKey(userId, accountId, account.authEpoch);
    const cached = await redis.get(key).catch(() => null);
    const parsedCache = cached ? parseCached(cached, account) : null;
    if (parsedCache) return parsedCache;
    const current = inFlight.get(key);
    if (current) return current;

    const operation = (async (): Promise<ProviderRemainingUsageResponse> => {
      let hostLease: ProviderAuthHostLease | null = null;
      let accountLease: { release(): Promise<void> } | null = null;
      try {
        // Hold the cross-worker host-provider fence before the account lock
        // and for the complete credential-bearing reader operation.
        hostLease = await input.acquireHostLease();
        accountLease = await input.codexLock.acquireOperation({
          accountId,
          authEpoch: account.authEpoch,
          operationId: randomUUID(),
        });
        const credential = await input.source.loadCredential(userId, accountId, account.authEpoch);
        if (!credential) return unavailable(account);
        let result: Awaited<ReturnType<typeof input.reader.read>>;
        try {
          result = await input.reader.read(credential.authJson);
        } catch (error) {
          // Save a login Codex rotated before its auth home failed to tear down.
          if (error instanceof CodexRateLimitsTeardownError && error.refreshedAuth) {
            await input.source
              .persistRefresh({ ...credential, nextAuthJson: error.refreshedAuth })
              .catch(() => undefined);
          }
          throw error;
        }
        // Save first: a failed read may still have rotated Codex's single-use refresh token.
        const refresh = result.refreshedAuth
          ? await input.source.persistRefresh({ ...credential, nextAuthJson: result.refreshedAuth })
          : "unchanged";
        // Settings renders the primary window; without one there is nothing to show.
        if (refresh === "conflict" || !result.usage?.primary) return unavailable(account);
        const response: ProviderRemainingUsageResponse = {
          account_id: accountId,
          provider: "codex",
          availability: "available",
          primary: result.usage.primary,
          secondary: result.usage.secondary,
          observed_at: null,
        };
        await redis.set(key, JSON.stringify(response), "PX", cacheTtlMs).catch(() => undefined);
        return response;
      } catch (error) {
        if (error instanceof CodexRateLimitsTeardownError && hostLease && accountLease) {
          blockedTeardown = {
            retry: error.retryTeardown,
            hostLease,
            accountLease,
          };
          hostLease = null;
          accountLease = null;
        }
        return unavailable(account);
      } finally {
        await accountLease?.release().catch(() => undefined);
        await hostLease?.release().catch(() => undefined);
      }
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, operation);
    return operation;
  }

  async function invalidate(userId: string, accountId: string, authEpoch: string): Promise<void> {
    await Promise.all([
      redis.del(cacheKey(userId, accountId, authEpoch)).catch(() => undefined),
      claudeUsageSnapshots.clear({ userId, accountId, authEpoch }).catch(() => undefined),
    ]);
  }

  async function shutdown(): Promise<void> {
    await Promise.allSettled([...inFlight.values()]);
    await recoverBlockedTeardown();
  }

  return { get, invalidate, shutdown };
}

export type ProviderRemainingUsageService = ReturnType<typeof createProviderRemainingUsageService>;
