import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import { type AwesomicTarget, type AwesomicTokens, refreshAwesomicTokens } from "./client.ts";
import {
  markAwesomicDisconnected,
  readAwesomicConnection,
  readAwesomicRefreshToken,
  saveRotatedAwesomicRefreshToken,
} from "./connection-store.ts";

/**
 * Short-lived access tokens for calls to Awesomic, minted from the stored refresh token.
 * Awesomic rotates the refresh token on every use, so one refresh runs at a time and the
 * new token is saved before the access token is handed out. Access tokens live in memory only.
 */
export interface AwesomicCloudDeps {
  readonly pool: PgPool;
  readonly awesomicUrl: string;
  readonly fetchImpl?: typeof fetch;
}

interface AwesomicAccess {
  readonly target: AwesomicTarget;
  readonly accessToken: string;
}

/** Refresh a minute early so a call never starts with a token about to expire. */
const EXPIRY_MARGIN_MS = 60_000;
const log = createLogger("awesomic-session");

let cached: { instanceId: string; accessToken: string; expiresAt: number } | null = null;
let inflight: Promise<AwesomicAccess | null> | null = null;

export function rememberAwesomicAccess(instanceId: string, tokens: AwesomicTokens): void {
  cached = { instanceId, accessToken: tokens.accessToken, expiresAt: Date.now() + tokens.expiresInSeconds * 1_000 };
}

export function forgetAwesomicAccess(): void {
  cached = null;
}

/** Awesomic refused the token: the grant is revoked there, so this Studio is disconnected. */
export async function disconnectAfterUnauthorized(deps: AwesomicCloudDeps, step: string): Promise<void> {
  forgetAwesomicAccess();
  await markAwesomicDisconnected(deps.pool);
  log.warn("Awesomic no longer accepts this Studio's token; disconnected", { event: "awesomic.revoked", step });
}

/**
 * An access token for this Studio, or `null` when it is not connected. Throws
 * `AwesomicCallError`: `offline` when Awesomic is unreachable, `unauthorized` when it refused the
 * stored token (the caller then runs `disconnectAfterUnauthorized`).
 */
export async function getAwesomicAccess(deps: AwesomicCloudDeps): Promise<AwesomicAccess | null> {
  const connection = await readAwesomicConnection(deps.pool);
  if (connection.status !== "connected") return null;
  const target = { awesomicUrl: deps.awesomicUrl, instanceId: connection.instanceId, fetchImpl: deps.fetchImpl };
  if (cached && cached.instanceId === connection.instanceId && cached.expiresAt - EXPIRY_MARGIN_MS > Date.now())
    return { target, accessToken: cached.accessToken };
  inflight ??= refresh(deps, target).finally(() => {
    inflight = null;
  });
  return inflight;
}

async function refresh(deps: AwesomicCloudDeps, target: AwesomicTarget): Promise<AwesomicAccess | null> {
  const stored = await readAwesomicRefreshToken(deps.pool);
  if (!stored) return null;
  const tokens = await refreshAwesomicTokens(target, stored);
  await saveRotatedAwesomicRefreshToken(deps.pool, tokens.refreshToken);
  rememberAwesomicAccess(target.instanceId, tokens);
  return { target, accessToken: tokens.accessToken };
}
