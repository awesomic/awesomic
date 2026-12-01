import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type Redis from "ioredis";
import { isValidUUID } from "@/shared/validation.ts";

/**
 * Short-lived state of one "connect these apps" chain, all in Redis:
 *
 * - **queue** (15 min): who started it, which apps, what is done or failed,
 *   where the chain runs and returns, and the hash of the browser cookie that
 *   ties the chain to the one browser that opened the handoff.
 * - **handoff** (60 s, single use): the `first_url` token the app opens in the
 *   browser. Consuming it is what binds that browser (cookie) to the queue.
 * - **step state** (10 min each, single use): the `state` on one Composio
 *   callback URL, carrying the connected account id Composio issued for it.
 *
 * Every one-time value is consumed with GETDEL, so a replay finds nothing.
 *
 * A chain that is not session-bound also carries a 6-digit **confirmation
 * code**: `start` returns it to the app that started the chain, and the system
 * browser must type it in before any sign-in (see `routes/apps-connections.ts`).
 */

const CONNECT_QUEUE_TTL_SECONDS = 15 * 60;
const CONNECT_HANDOFF_TTL_SECONDS = 60;
const CONNECT_STEP_TTL_SECONDS = 10 * 60;
export const APPS_CONNECT_COOKIE = "apps_connect";
/** The browser-visible path of the go/callback routes (`/api` is stripped before the worker). */
const APPS_CONNECT_COOKIE_PATH = "/api/apps/connections";

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;
const queueKey = (queueId: string) => `apps:connect:queue:${queueId}`;
const handoffKey = (token: string) => `apps:connect:handoff:${token}`;
const stepKey = (state: string) => `apps:connect:state:${state}`;

/** The one Composio link a queue has outstanding; reused until its step is consumed or expires. */
export type PendingConnectStep = ComposioPendingConnectStep | CustomMcpPendingConnectStep;
interface ComposioPendingConnectStep {
  kind?: "composio";
  state: string;
  toolkit: string;
  connectedAccountId: string;
  redirectUrl: string;
}
export interface CustomMcpPendingConnectStep {
  kind: "custom_mcp";
  state: string;
  installationId: string;
  pkceVerifier: string;
  displayName?: string;
  resource?: string;
  issuer?: string;
  /** The registration version the chain started on; `go` refuses to continue on any other. */
  registrationId?: string;
  clientId?: string;
  tokenEndpoint?: string;
  /** The MCP endpoint the post-sign-in probe hits (the resource may only be its prefix). */
  endpointUrl?: string;
  redirectUrl?: string;
}

export interface ConnectQueue {
  userId: string;
  /** The starter's full Studio email, named on the system-browser pages so a person can tell it is not theirs. */
  email: string;
  toolkits: string[];
  /** toolkit → its pending `user_app_connections` row. */
  connectionIds: Record<string, string>;
  done: string[];
  failed: string[];
  returnTo: string;
  connectOrigin: string;
  /** sha256 of the cookie secret, set when the handoff is consumed; null before. */
  cookieHash: string | null;
  /**
   * The chain runs in the browser the person started it in (not handed to the
   * system browser), so every step must carry their own Studio session; the
   * queue cookie alone binds only a system-browser handoff.
   */
  sessionBound: boolean;
  /**
   * sha256 of the confirmation code a cookie-only chain must be given in the
   * system browser; null for a session-bound chain, which proves the person by
   * their session instead.
   */
  confirmCodeHash: string | null;
  /** True once the system browser typed the confirmation code. */
  confirmed: boolean;
  /** The Composio link issued and not yet answered: at most one per queue. */
  pendingStep: PendingConnectStep | null;
}

export type ConnectStep = ComposioConnectStep | CustomMcpConnectStep;
interface ComposioConnectStep {
  kind?: "composio";
  queueId: string;
  userId: string;
  toolkit: string;
  connectionId: string;
  /** The account Composio created for this link; the callback must name the same one. */
  connectedAccountId: string;
}
export interface CustomMcpConnectStep {
  kind: "custom_mcp";
  queueId: string;
  userId: string;
  installationId: string;
  pkceVerifier: string;
  registrationId?: string;
  clientId?: string;
  tokenEndpoint?: string;
  resource?: string;
  endpointUrl?: string;
  redirectUri?: string;
  issuer?: string;
}

/** 32 base64url characters (24 random bytes). */
export function newConnectToken(): string {
  return randomBytes(24).toString("base64url");
}

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseJson(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parsePendingStep(value: unknown): PendingConnectStep | null | undefined {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const { state, toolkit, connectedAccountId, redirectUrl, kind, installationId, pkceVerifier } = record;
  if (kind === "custom_mcp") {
    if (
      typeof state !== "string" ||
      !TOKEN_PATTERN.test(state) ||
      typeof installationId !== "string" ||
      !isValidUUID(installationId) ||
      typeof pkceVerifier !== "string"
    )
      return undefined;
    return {
      kind,
      state,
      installationId,
      pkceVerifier,
      ...(typeof record.displayName === "string" ? { displayName: record.displayName } : {}),
      ...(typeof record.resource === "string" ? { resource: record.resource } : {}),
      ...(typeof record.issuer === "string" ? { issuer: record.issuer } : {}),
      ...(typeof record.registrationId === "string" ? { registrationId: record.registrationId } : {}),
      ...(typeof record.clientId === "string" ? { clientId: record.clientId } : {}),
      ...(typeof record.tokenEndpoint === "string" ? { tokenEndpoint: record.tokenEndpoint } : {}),
      ...(typeof record.endpointUrl === "string" ? { endpointUrl: record.endpointUrl } : {}),
      ...(typeof record.redirectUrl === "string" ? { redirectUrl: record.redirectUrl } : {}),
    };
  }
  if (kind !== undefined && kind !== "composio") return undefined;
  if (
    typeof state !== "string" ||
    !TOKEN_PATTERN.test(state) ||
    typeof toolkit !== "string" ||
    typeof connectedAccountId !== "string" ||
    connectedAccountId === "" ||
    typeof redirectUrl !== "string"
  ) {
    return undefined;
  }
  // Keep the legacy Composio wire shape byte-for-byte compatible.  `kind` is
  // only meaningful for the custom MCP variant; older queues never carried it.
  return { state, toolkit, connectedAccountId, redirectUrl };
}

function parseQueue(raw: string | null): ConnectQueue | null {
  const v = parseJson(raw);
  if (!v) return null;
  const ids = v.connectionIds;
  const pendingStep = parsePendingStep(v.pendingStep);
  if (
    typeof v.userId !== "string" ||
    !isValidUUID(v.userId) ||
    typeof v.email !== "string" ||
    !stringArray(v.toolkits) ||
    !stringArray(v.done) ||
    !stringArray(v.failed) ||
    typeof v.returnTo !== "string" ||
    typeof v.connectOrigin !== "string" ||
    (v.cookieHash !== null && typeof v.cookieHash !== "string") ||
    typeof v.sessionBound !== "boolean" ||
    (v.confirmCodeHash !== null && typeof v.confirmCodeHash !== "string") ||
    typeof v.confirmed !== "boolean" ||
    pendingStep === undefined ||
    typeof ids !== "object" ||
    ids === null ||
    !Object.values(ids).every((id) => typeof id === "string" && isValidUUID(id))
  ) {
    return null;
  }
  return {
    userId: v.userId,
    email: v.email,
    toolkits: v.toolkits,
    connectionIds: ids as Record<string, string>,
    done: v.done,
    failed: v.failed,
    returnTo: v.returnTo,
    connectOrigin: v.connectOrigin,
    cookieHash: v.cookieHash,
    sessionBound: v.sessionBound,
    confirmCodeHash: v.confirmCodeHash,
    confirmed: v.confirmed,
    pendingStep,
  };
}

export function parseConnectStep(raw: string | null): ConnectStep | null {
  const v = parseJson(raw);
  if (!v) return null;
  const { queueId, userId, toolkit, connectionId, connectedAccountId, kind, installationId, pkceVerifier } = v;
  if (kind === "custom_mcp") {
    if (
      !(
        typeof queueId === "string" &&
        isValidUUID(queueId) &&
        typeof userId === "string" &&
        isValidUUID(userId) &&
        typeof installationId === "string" &&
        isValidUUID(installationId) &&
        typeof pkceVerifier === "string"
      )
    )
      return null;
    const stamped = [
      "registrationId",
      "clientId",
      "tokenEndpoint",
      "resource",
      "endpointUrl",
      "redirectUri",
      "issuer",
    ] as const;
    for (const key of stamped) {
      if (v[key] !== undefined && typeof v[key] !== "string") return null;
    }
    return {
      kind,
      queueId,
      userId,
      installationId,
      pkceVerifier,
      ...Object.fromEntries(stamped.filter((key) => typeof v[key] === "string").map((key) => [key, v[key]])),
    };
  }
  if (kind !== undefined && kind !== "composio") return null;
  if (
    typeof queueId !== "string" ||
    !isValidUUID(queueId) ||
    typeof userId !== "string" ||
    !isValidUUID(userId) ||
    typeof toolkit !== "string" ||
    typeof connectionId !== "string" ||
    !isValidUUID(connectionId) ||
    typeof connectedAccountId !== "string" ||
    connectedAccountId === ""
  ) {
    return null;
  }
  // Composio steps predate the discriminant and must keep their old shape.
  return { queueId, userId, toolkit, connectionId, connectedAccountId };
}

/** The next app of the chain, or null when every app is done or failed. */
export function nextToolkit(queue: ConnectQueue): string | null {
  return queue.toolkits.find((toolkit) => !queue.done.includes(toolkit) && !queue.failed.includes(toolkit)) ?? null;
}

/** How long one request may hold a queue's next step while it issues a partner link. */
const ADVANCE_LOCK_TTL_MS = 20_000;
const advanceLockKey = (queueId: string) => `apps:connect:advance:v1:${queueId}`;
const RELEASE_IF_OWNER = `if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end return 0`;

export function createConnectStateStore(redis: Redis) {
  return {
    async createQueue(queueId: string, queue: ConnectQueue): Promise<void> {
      await redis.set(queueKey(queueId), JSON.stringify(queue), "EX", CONNECT_QUEUE_TTL_SECONDS);
    },

    /**
     * A short exclusive claim on a queue's next step, so two Continue presses at
     * once cannot each issue a partner link. Returns the claim's token, or null
     * while another request holds it.
     */
    async claimAdvance(queueId: string): Promise<string | null> {
      const token = newConnectToken();
      const result = await redis.set(advanceLockKey(queueId), token, "PX", ADVANCE_LOCK_TTL_MS, "NX");
      return result === "OK" ? token : null;
    },

    /** Release a claim taken by `claimAdvance`; a claim that expired and was retaken is left alone. */
    async releaseAdvance(queueId: string, token: string): Promise<void> {
      await redis.eval(RELEASE_IF_OWNER, 1, advanceLockKey(queueId), token);
    },

    async loadQueue(queueId: string): Promise<ConnectQueue | null> {
      if (!isValidUUID(queueId)) return null;
      return parseQueue(await redis.get(queueKey(queueId)));
    },

    /** Rewrite a live queue keeping its expiry; an expired queue stays gone (XX). */
    async saveQueue(queueId: string, queue: ConnectQueue): Promise<boolean> {
      const result = await redis.call("SET", queueKey(queueId), JSON.stringify(queue), "XX", "KEEPTTL");
      return result === "OK";
    },

    async deleteQueue(queueId: string): Promise<void> {
      await redis.del(queueKey(queueId));
    },

    async createHandoff(queueId: string): Promise<string> {
      const token = newConnectToken();
      await redis.set(handoffKey(token), queueId, "EX", CONNECT_HANDOFF_TTL_SECONDS);
      return token;
    },

    /** Single use: the second read of the same handoff finds nothing. */
    async consumeHandoff(token: string | null): Promise<string | null> {
      if (!token || !TOKEN_PATTERN.test(token)) return null;
      const queueId = await redis.getdel(handoffKey(token));
      return queueId && isValidUUID(queueId) ? queueId : null;
    },

    /** `state` is minted first (it rides on the callback URL Composio is given), then bound here. */
    async putStep(state: string, step: ConnectStep): Promise<void> {
      await redis.set(stepKey(state), JSON.stringify(step), "EX", CONNECT_STEP_TTL_SECONDS);
    },

    /** Whether a step's state is still waiting for its callback (not consumed, not expired). */
    async stepAlive(state: string): Promise<boolean> {
      return TOKEN_PATTERN.test(state) && (await redis.exists(stepKey(state))) === 1;
    },

    /** Single use: a replayed callback finds nothing. */
    async consumeStep(state: string | null): Promise<ConnectStep | null> {
      if (!state || !TOKEN_PATTERN.test(state)) return null;
      return parseConnectStep(await redis.getdel(stepKey(state)));
    },
  };
}

export type ConnectStateStore = ReturnType<typeof createConnectStateStore>;

/** A fresh cookie secret for a queue: the cookie value and the hash the queue keeps. */
export function issueConnectCookie(queueId: string): { value: string; hash: string } {
  const secret = newConnectToken();
  return { value: `${queueId}.${secret}`, hash: hashSecret(secret) };
}

export function connectCookieHeader(value: string, secure: boolean): string {
  return `${APPS_CONNECT_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=${APPS_CONNECT_COOKIE_PATH}; Max-Age=${CONNECT_QUEUE_TTL_SECONDS}${secure ? "; Secure" : ""}`;
}

export function clearConnectCookieHeader(secure: boolean): string {
  return `${APPS_CONNECT_COOKIE}=; HttpOnly; SameSite=Lax; Path=${APPS_CONNECT_COOKIE_PATH}; Max-Age=0${secure ? "; Secure" : ""}`;
}

/** The queue id the browser's cookie claims, with its secret; null when absent or malformed. */
export function readConnectCookie(req: Request): { queueId: string; secret: string } | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name !== APPS_CONNECT_COOKIE) continue;
    const [queueId, secret] = rest.join("=").split(".");
    if (queueId && secret && isValidUUID(queueId) && TOKEN_PATTERN.test(secret)) return { queueId, secret };
  }
  return null;
}

/** True only when the cookie names this queue and carries the secret whose hash the queue holds. */
export function cookieOpensQueue(
  cookie: { queueId: string; secret: string } | null,
  queueId: string,
  queue: ConnectQueue,
): boolean {
  if (!cookie || cookie.queueId !== queueId || !queue.cookieHash) return false;
  const expected = Buffer.from(queue.cookieHash, "hex");
  const supplied = Buffer.from(hashSecret(cookie.secret), "hex");
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

/** A fresh 6-digit confirmation code and the hash the queue keeps. */
export function issueConfirmCode(): { code: string; hash: string } {
  const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
  return { code, hash: hashSecret(code) };
}

/** True only when `supplied` is the code whose hash the queue holds. */
export function confirmCodeMatches(supplied: string, hash: string | null): boolean {
  if (!hash || !/^\d{6}$/.test(supplied)) return false;
  const expected = Buffer.from(hash, "hex");
  const actual = Buffer.from(hashSecret(supplied), "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
