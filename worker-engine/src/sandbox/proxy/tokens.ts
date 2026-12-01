// worker-engine/src/sandbox/proxy/tokens.ts
//
// Per-sandbox tokens for the host broker proxies (/proxy/openai, /proxy/anthropic).
// The token is a STATELESS signed value with sandbox, scope, generation, execution owner, expiry, and nonce.
// so it survives a worker restart and validates on any worker without shared
// state (the previous in-memory map dropped every live token on restart and
// could not work across workers). General broker revocation retains a
// best-effort compatibility path; security-sensitive Cursor cleanup awaits the
// cross-worker Redis write and is additionally bounded by a durable DB lease.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Redis } from "ioredis";
import {
  isRuntimeTokenAudience,
  RUNTIME_TOKEN_AUDIENCE_LLM_CURSOR,
  type RuntimeTokenAudience,
} from "@/runtime/runtime-wire.ts";
import { PROJECT_VM_SESSION_CEILING_MS } from "../timeout-deadline.ts";

const TOKEN_PREFIX = "sbx_";
/** Browser is a Vercel-sandbox broker audience, not a DB-backed runtime-token audience. */
export const SANDBOX_TOKEN_AUDIENCE_BROWSER = "browser.browse" as const;
/** Read-only stream of one stored file into the project VM; never a DB runtime-token audience. */
export const SANDBOX_TOKEN_AUDIENCE_PROJECT_FILE_STREAM = "project.files.stream" as const;
/**
 * Host-served first-party MCP servers (schedule, ask-user, skills) a Vercel
 * sandbox reaches over streamable HTTP. Vercel-only like Browser: DigitalOcean
 * runtimes get no `rt_` audience for it until their token enum carries one.
 */
export const SANDBOX_TOKEN_AUDIENCE_STUDIO_TOOLS = "studio.tools" as const;
export type SandboxTokenAudience =
  | RuntimeTokenAudience
  | typeof SANDBOX_TOKEN_AUDIENCE_BROWSER
  | typeof SANDBOX_TOKEN_AUDIENCE_PROJECT_FILE_STREAM
  | typeof SANDBOX_TOKEN_AUDIENCE_STUDIO_TOOLS;
export type SandboxProviderOwnerKind = "agent_turn" | "memory_refresh";
/** Redis key namespace for the cross-worker revocation denylist. */
const REVOKED_KEY_PREFIX = "sandbox:proxy:revoked:";
/** Run scopes (agent session ids) whose earlier tokens are revoked; value = revocation time ms. */
const REVOKED_SCOPE_KEY_PREFIX = "sandbox:proxy:revoked-scope:";
/** Hashed namespace used by post-exchange issuer-liveness checks. */
const REVOKED_IDENTITY_KEY_PREFIX = "sandbox:proxy:revoked-identity:";
/** Token lifetime — the session ceiling, so a long turn never dies to an expired token. */
const TOKEN_TTL_MS = PROJECT_VM_SESSION_CEILING_MS;

/**
 * HMAC signing secret. Set SANDBOX_TOKEN_SECRET in the worker env so tokens
 * stay valid across restarts and across workers. Falls back to a per-process
 * random secret (legacy single-worker behaviour) when unset.
 */
const SIGNING_SECRET =
  process.env.SANDBOX_TOKEN_SECRET && process.env.SANDBOX_TOKEN_SECRET.length >= 16
    ? process.env.SANDBOX_TOKEN_SECRET
    : crypto.randomUUID() + crypto.randomUUID();

/** Best-effort within-process revocation (token identity → embedded expiry ms). */
const revokedUntil = new Map<string, number>();
/** Within-process run-scope revocation (run scope → revocation time ms). */
const revokedScopesAt = new Map<string, number>();

/**
 * Optional Redis client for CROSS-WORKER revocation. The in-memory map above
 * only revokes within the worker that issued the revoke; with >1 active worker a
 * revoked token stays valid elsewhere until its TTL. When configured at boot
 * (configureSandboxTokenDenylist), revocations are mirrored to Redis and the
 * brokers consult it via `isSandboxTokenRevoked`. Null → in-memory only (single
 * worker / tests).
 */
let denylistRedis: Redis | null = null;

/** Wire the cross-worker revocation denylist (call once at boot). */
export function configureSandboxTokenDenylist(redis: Redis | null): void {
  denylistRedis = redis;
}

function sign(payload: string): string {
  return createHmac("sha256", SIGNING_SECRET).update(payload).digest("base64url");
}

export interface ValidatedSandboxToken {
  sandboxName: string;
  /** Host-bound run scope (e.g. the session id) signed into the token; "" if none. */
  runScope: string;
  /** Host-bound user-message id used by the provider admission fence. */
  turnScope?: string;
  /** Server-signed sandbox generation: 0 initial, 1 the sole authorized recovery. */
  recoveryGeneration: 0 | 1;
  /** Durable execution owner for generation 1; absent on initial generation 0. */
  recoveryOwner?: string;
  /** Exact broker audience for credential-bearing endpoints. Absent on legacy/general RPC tokens. */
  audience?: SandboxTokenAudience;
  /** Closed durable owner kind for provider admission; legacy agent tokens omit it. */
  providerOwnerKind?: SandboxProviderOwnerKind;
}

/** Secret-free identity for one exact sbx_ credential, including its recovery generation and scopes. */
export interface SandboxTokenIssuer {
  tokenIdentity: string;
  expiresAt: number;
}

function sandboxTokenIdentity(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

export function sandboxTokenIssuer(token: string): SandboxTokenIssuer | null {
  const expiresAt = parseExpiry(token);
  if (expiresAt === null) return null;
  return {
    tokenIdentity: sandboxTokenIdentity(token),
    expiresAt,
  };
}

export function issueSandboxToken(
  sandboxName: string,
  runScope = "",
  audience?: SandboxTokenAudience,
  turnScope = "",
  recoveryGeneration: 0 | 1 = 0,
  recoveryOwner = "",
  ttlMs: number = TOKEN_TTL_MS,
  providerOwnerKind?: SandboxProviderOwnerKind,
): string {
  if ((recoveryGeneration === 1) !== Boolean(recoveryOwner)) {
    throw new Error("Sandbox recovery generation and execution owner must be issued together");
  }
  if (
    providerOwnerKind === "memory_refresh" &&
    (!runScope ||
      !turnScope ||
      recoveryGeneration !== 0 ||
      recoveryOwner ||
      audience !== RUNTIME_TOKEN_AUDIENCE_LLM_CURSOR)
  ) {
    throw new Error("Memory refresh provider authority requires exact run, attempt, and Cursor audience");
  }
  // The nonce guarantees
  // two tokens for the same sandbox differ even in the same millisecond; runScope
  // binds the token to a host-trusted run so a sandbox can't spoof it in a body.
  // Audience-scoped tokens cannot be replayed at another credential-bearing broker.
  const payload = [
    Buffer.from(sandboxName).toString("base64url"),
    Date.now() + ttlMs,
    // The nonce carries the issue time, so a run-scope revocation can spare
    // tokens issued after it. Verification never parses the nonce otherwise.
    `${Date.now().toString(36)}-${randomBytes(8).toString("hex")}`,
    Buffer.from(runScope).toString("base64url"),
    Buffer.from(audience ?? "").toString("base64url"),
    Buffer.from(turnScope).toString("base64url"),
    String(recoveryGeneration),
    Buffer.from(recoveryOwner).toString("base64url"),
    Buffer.from(providerOwnerKind ?? "").toString("base64url"),
  ].join(".");
  return `${TOKEN_PREFIX}${payload}.${sign(payload)}`;
}

/** Verify prefix/HMAC/expiry/revocation; return the embedded fields or null. */
function verifyAndParse(token: string): ValidatedSandboxToken | null {
  if (!token.startsWith(TOKEN_PREFIX)) return null;
  if (revokedUntil.has(sandboxTokenIdentity(token))) return null;
  const body = token.slice(TOKEN_PREFIX.length);
  const lastDot = body.lastIndexOf(".");
  if (lastDot < 0) return null;
  const payload = body.slice(0, lastDot);
  const sig = body.slice(lastDot + 1);

  const expected = sign(payload);
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expected);
  if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) return null;

  // Legacy tokens can have only name, expiry, and nonce; current tokens add scope, audience, turn,
  // recovery generation, and the durable generation-1 execution owner.
  const parts = payload.split(".");
  if (parts.length < 3 || parts.length > 9) return null;
  const expiry = Number(parts[1]);
  if (!Number.isFinite(expiry) || expiry < Date.now()) return null;
  const rawAudienceValue = parts.length >= 5 ? Buffer.from(parts[4] ?? "", "base64url").toString("utf8") : "";
  const rawAudience = rawAudienceValue || undefined;
  if (
    rawAudience !== undefined &&
    rawAudience !== SANDBOX_TOKEN_AUDIENCE_BROWSER &&
    rawAudience !== SANDBOX_TOKEN_AUDIENCE_PROJECT_FILE_STREAM &&
    rawAudience !== SANDBOX_TOKEN_AUDIENCE_STUDIO_TOOLS &&
    !isRuntimeTokenAudience(rawAudience)
  ) {
    return null;
  }
  const rawRecoveryGeneration = parts.length >= 7 ? parts[6] : "0";
  if (rawRecoveryGeneration !== "0" && rawRecoveryGeneration !== "1") return null;
  const recoveryOwner = parts.length >= 8 ? Buffer.from(parts[7] ?? "", "base64url").toString("utf8") : "";
  if ((rawRecoveryGeneration === "1") !== Boolean(recoveryOwner)) return null;
  const rawOwnerKind = parts.length >= 9 ? Buffer.from(parts[8] ?? "", "base64url").toString("utf8") : "";
  if (rawOwnerKind && rawOwnerKind !== "agent_turn" && rawOwnerKind !== "memory_refresh") return null;
  if (
    rawOwnerKind === "memory_refresh" &&
    (!parts[3] || !parts[5] || rawRecoveryGeneration !== "0" || rawAudience !== RUNTIME_TOKEN_AUDIENCE_LLM_CURSOR)
  )
    return null;

  const runScope = parts.length >= 4 ? Buffer.from(parts[3] ?? "", "base64url").toString("utf8") : "";
  if (runScope && issuedBeforeScopeRevocation(revokedScopesAt.get(runScope), parts[2] ?? "")) return null;

  return {
    sandboxName: Buffer.from(parts[0] ?? "", "base64url").toString("utf8"),
    runScope,
    recoveryGeneration: Number(rawRecoveryGeneration) as 0 | 1,
    ...(recoveryOwner ? { recoveryOwner } : {}),
    ...(parts.length >= 6 && parts[5] ? { turnScope: Buffer.from(parts[5], "base64url").toString("utf8") } : {}),
    ...(rawAudience ? { audience: rawAudience } : {}),
    ...(rawOwnerKind ? { providerOwnerKind: rawOwnerKind as SandboxProviderOwnerKind } : {}),
  };
}

/**
 * Validate a token and return the sandbox name it was issued for, or null.
 * (Despite the name it does NOT consume — one token is used many times per turn.)
 */
export function validateAndConsumeSandboxToken(token: string): string | null {
  const parsed = verifyAndParse(token);
  return parsed && !parsed.audience ? parsed.sandboxName : null;
}

/**
 * Return the signed scope. With `expectedAudience`, require an exact audience;
 * without one, reject audience-scoped tokens so they cannot be replayed at
 * legacy/general RPC brokers.
 */
export function validateSandboxTokenWithScope(
  token: string,
  expectedAudience?: SandboxTokenAudience,
): ValidatedSandboxToken | null {
  const parsed = verifyAndParse(token);
  if (!parsed) return null;
  if (expectedAudience) return parsed.audience === expectedAudience ? parsed : null;
  return parsed.audience ? null : parsed;
}

function mirrorSandboxTokenRevocation(token: string, issuer: SandboxTokenIssuer): Promise<void> | null {
  // Mirror to Redis for cross-worker revocation (best-effort; in-memory is the
  // fast local path). TTL = the token's remaining lifetime, so the key
  // self-expires exactly when the token would have anyway.
  if (!denylistRedis) return null;
  const ttlSec = Math.ceil((issuer.expiresAt - Date.now()) / 1000);
  if (ttlSec <= 0) return null;
  return Promise.all([
    denylistRedis.set(REVOKED_KEY_PREFIX + token, "1", "EX", ttlSec),
    denylistRedis.set(REVOKED_IDENTITY_KEY_PREFIX + issuer.tokenIdentity, "1", "EX", ttlSec),
  ]).then(() => undefined);
}

async function revokeSandboxTokenInternal(token: string, awaitRedis: boolean): Promise<void> {
  pruneExpiredRevocations();
  const issuer = sandboxTokenIssuer(token);
  if (!issuer) return;
  revokedUntil.set(issuer.tokenIdentity, issuer.expiresAt);
  const mirrored = mirrorSandboxTokenRevocation(token, issuer);
  if (awaitRedis && mirrored) await mirrored;
  else void mirrored?.catch(() => undefined);
}

/** Compatibility path for non-Cursor brokers whose cleanup remains best-effort. */
export function revokeSandboxToken(token: string): void {
  void revokeSandboxTokenInternal(token, false);
}

/** Cursor cleanup must observe cross-worker revocation failure before release. */
export function revokeSandboxTokenAndWait(token: string): Promise<void> {
  return revokeSandboxTokenInternal(token, true);
}

/**
 * App-runtime sbx_ credentials authorize lifecycle control, so their release
 * has a stronger contract than legacy broker cleanup: without Redis there is no
 * cross-worker revocation proof and the caller must not park or stop the VM.
 */
export async function revokeSandboxTokenAndRequireDenylist(token: string): Promise<void> {
  if (!denylistRedis) throw new Error("sandbox token denylist is unavailable");
  pruneExpiredRevocations();
  const issuer = sandboxTokenIssuer(token);
  if (!issuer) return;
  // A failed cross-worker commit leaves the VM active. Do not poison this
  // worker's copy first: the unchanged lease must be able to retry release
  // with its still-valid app-runtime credential once Redis recovers.
  await mirrorSandboxTokenRevocation(token, issuer);
  revokedUntil.set(issuer.tokenIdentity, issuer.expiresAt);
}

/** Fail-closed liveness check for a stored JWT's exact sbx_ issuer. */
export async function isSandboxTokenIssuerActive(issuer: SandboxTokenIssuer): Promise<boolean> {
  if (issuer.expiresAt <= Date.now() || revokedUntil.has(issuer.tokenIdentity)) return false;
  if (!denylistRedis) return true;
  return (await denylistRedis.exists(REVOKED_IDENTITY_KEY_PREFIX + issuer.tokenIdentity)) === 0;
}

/**
 * Cross-worker revocation check. A token revoked on ANOTHER worker (mirrored to
 * Redis) is rejected here even though this worker's in-memory denylist (enforced
 * in verifyAndParse) never saw the revoke. Fail-OPEN on a Redis error / no Redis
 * configured — the in-memory denylist + signed token expiry + path allowlist remain
 * the bounds, so a Redis blip can't lock out legitimate in-sandbox traffic.
 */
export async function isSandboxTokenRevoked(token: string): Promise<boolean> {
  if (!denylistRedis) return false;
  try {
    return await isRevokedInRedis(denylistRedis, token);
  } catch {
    return false;
  }
}

/** App-runtime requests fail closed when global denylist state cannot be read. */
export async function isSandboxTokenRevokedStrict(token: string): Promise<boolean> {
  if (!denylistRedis) throw new Error("sandbox token denylist is unavailable");
  return isRevokedInRedis(denylistRedis, token);
}

async function isRevokedInRedis(redis: Redis, token: string): Promise<boolean> {
  const { runScope, nonce } = unverifiedScopeAndNonce(token);
  const [identityRevoked, legacyRevoked, scopeRevokedAt] = await Promise.all([
    redis.exists(REVOKED_IDENTITY_KEY_PREFIX + sandboxTokenIdentity(token)),
    redis.exists(REVOKED_KEY_PREFIX + token),
    runScope ? redis.get(REVOKED_SCOPE_KEY_PREFIX + runScope) : null,
  ]);
  return (
    identityRevoked === 1 ||
    legacyRevoked === 1 ||
    issuedBeforeScopeRevocation(scopeRevokedAt === null ? undefined : Number(scopeRevokedAt), nonce)
  );
}

/**
 * Revoke every token issued so far for these run scopes (agent session ids),
 * on this worker and, when configured, across workers. Tokens issued later for
 * the same scope stay valid. Used when a chat is deleted or its member removed.
 */
export async function revokeSandboxTokensForRunScopes(runScopes: readonly string[]): Promise<void> {
  pruneExpiredRevocations();
  const now = Date.now();
  for (const scope of runScopes) revokedScopesAt.set(scope, now);
  if (!denylistRedis) return;
  const ttlSec = Math.ceil(TOKEN_TTL_MS / 1000);
  const redis = denylistRedis;
  await Promise.all(runScopes.map((scope) => redis.set(REVOKED_SCOPE_KEY_PREFIX + scope, String(now), "EX", ttlSec)));
}

/** A token whose nonce carries no issue time predates run-scope revocation and counts as issued before it. */
function issuedBeforeScopeRevocation(revokedAt: number | undefined, nonce: string): boolean {
  if (revokedAt === undefined || !Number.isFinite(revokedAt)) return false;
  const issuedAt = /^([0-9a-z]+)-[0-9a-f]{16}$/.exec(nonce)?.[1];
  return issuedAt === undefined || Number.parseInt(issuedAt, 36) <= revokedAt;
}

/** Run scope and nonce of a token the caller already verified. */
function unverifiedScopeAndNonce(token: string): { runScope: string; nonce: string } {
  const body = token.startsWith(TOKEN_PREFIX) ? token.slice(TOKEN_PREFIX.length) : "";
  const parts = body.slice(0, Math.max(0, body.lastIndexOf("."))).split(".");
  return { runScope: Buffer.from(parts[3] ?? "", "base64url").toString("utf8"), nonce: parts[2] ?? "" };
}

function parseExpiry(token: string): number | null {
  if (!token.startsWith(TOKEN_PREFIX)) return null;
  const body = token.slice(TOKEN_PREFIX.length);
  const firstSep = body.indexOf(".");
  const secondSep = body.indexOf(".", firstSep + 1);
  if (firstSep < 0 || secondSep < 0) return null;
  const expiry = Number(body.slice(firstSep + 1, secondSep));
  return Number.isFinite(expiry) ? expiry : null;
}

function pruneExpiredRevocations(): void {
  const now = Date.now();
  for (const [token, expiry] of revokedUntil) {
    if (expiry < now) revokedUntil.delete(token);
  }
  for (const [scope, revokedAt] of revokedScopesAt) {
    if (revokedAt + TOKEN_TTL_MS < now) revokedScopesAt.delete(scope);
  }
}
