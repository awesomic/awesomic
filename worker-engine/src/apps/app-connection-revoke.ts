import type { PgPool } from "@/db/pool.ts";
import type { WorkerConfig } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";
import { agentBoundAppError } from "./agent-bound-content.ts";
import { createAppConnectionsStore } from "./app-connections-store.ts";
import { composioUserId } from "./app-wire.ts";
import { type ComposioClient, ComposioError, createComposioClient } from "./composio-client.ts";

const log = createLogger("app-connection-revoke");

/**
 * Composio's answer when the toolkit has no revoke configuration (ClickUp) or its
 * auth scheme is not OAuth2: there is no provider call that could revoke the
 * grant, so deleting the account is all that is left to do.
 */
const NO_UPSTREAM_REVOKE = 400;
/** Composio's answer when the account is not ACTIVE (expired, failed, inactive): it holds no grant to revoke. */
const NOT_REVOKABLE = 409;
/** Composio no longer knows the account: it is already gone. */
const NOT_FOUND = 404;

/**
 * Remove a connected account at Composio: revoke the provider grant, then
 * delete the account. A revoke Composio refuses because the toolkit has no
 * upstream revoke (400) or the account is not active (409) has nothing to
 * revoke and still goes on to delete; an account Composio no longer knows (404)
 * is already gone at either step. Any other failure is logged with its step and
 * throws so the caller can retry.
 */
export async function removeComposioAccount(client: ComposioClient, accountId: string): Promise<void> {
  const steps = [
    { step: "revoke", run: client.revokeConnectedAccount, done: [NOT_FOUND, NO_UPSTREAM_REVOKE, NOT_REVOKABLE] },
    { step: "delete", run: client.deleteConnectedAccount, done: [NOT_FOUND] },
  ];
  for (const { step, run, done } of steps) {
    try {
      await run(accountId);
    } catch (err) {
      if (err instanceof ComposioError && done.includes(err.status)) continue;
      if (err instanceof ComposioError) {
        log.warn("could not remove a Composio account", {
          step,
          status: err.status,
          code: agentBoundAppError(err.code, err.detail)?.slug ?? "provider_error",
        });
      }
      throw err;
    }
  }
}

type AppsComposioConfig = Pick<WorkerConfig, "composioApiKey" | "composioBaseUrl">;

/** The worker's Composio client, or null when the Apps connections feature is not configured. */
export function createConfiguredComposioClient(config: Partial<AppsComposioConfig>): ComposioClient | null {
  if (!config.composioApiKey || !config.composioBaseUrl) return null;
  return createComposioClient({ apiKey: config.composioApiKey, baseUrl: config.composioBaseUrl });
}

/**
 * Account deletion's app cleanup for one connection: remove its Composio
 * account, then mark the row revoked. Without a configured client it fails, so
 * the deletion retries rather than leaving a live grant behind.
 */
export function createAccountAppConnectionRevoker(pool: PgPool, client: ComposioClient | null) {
  const store = createAppConnectionsStore(pool);
  return async (userId: string, connectionId: string, externalAccountId: string): Promise<void> => {
    if (!client) throw new Error("ACCOUNT_DELETION_APP_CONNECTION_CLEANUP_UNAVAILABLE");
    await removeComposioAccount(client, externalAccountId);
    await store.markRevoked(userId, connectionId);
  };
}

/**
 * Account deletion's sweep of every account Composio holds under the user's
 * Composio id, including ones our rows never recorded (a sign-in abandoned
 * after Composio created the account). Removes each, then reads the list again
 * and throws if anything is left, so the deletion retries instead of leaving a
 * grant behind. Null without a configured client: no key, no accounts there.
 */
export function createAccountAppPartnerSweep(client: ComposioClient | null) {
  if (!client) return undefined;
  return async (userId: string): Promise<void> => {
    const partnerUserId = composioUserId(userId);
    const removed = new Set<string>();
    let cursor: string | null = null;
    do {
      const page = await client.listConnectedAccountIds(partnerUserId, cursor);
      for (const id of page.ids) {
        if (removed.has(id)) continue;
        await removeComposioAccount(client, id);
        removed.add(id);
      }
      cursor = page.nextCursor;
    } while (cursor);
    const left = (await client.listConnectedAccountIds(partnerUserId, null)).ids.filter((id) => !removed.has(id));
    if (left.length > 0) throw new Error("ACCOUNT_DELETION_APP_PARTNER_CLEANUP_PENDING");
  };
}
