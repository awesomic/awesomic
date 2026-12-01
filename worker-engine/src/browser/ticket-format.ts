/**
 * The browser host ticket format, shared verbatim by the worker (which mints)
 * and the browser host on the project VM (which verifies). The host bundle
 * imports this file directly, so it imports only `node:crypto` and the
 * import-free wire contract — never worker modules.
 *
 * Wire: `<claims>.<sig>` where
 * - `claims` = base64url(UTF-8 JSON `{aud, op, user_id, project_id, tab_id?, exp, jti}`)
 * - `sig`    = base64url(HMAC-SHA256(K, "browser-ticket-v1." + claims)) — 43 chars
 * - `aud` is always `"browser-host"`; `exp` is epoch **seconds**; `jti` a UUID v4;
 *   `user_id` is null only for `op: "health"`.
 *
 * Every ticket lives at most `BROWSER_TICKET_MAX_TTL_S` seconds. Stream tickets
 * are single-use: the verifier keeps their `jti` until expiry (`BrowserTicketReplayGuard`).
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { isBrowserUuid } from "@/shared/browser-contract.ts";

const BROWSER_TICKET_AUDIENCE = "browser-host";
const BROWSER_TICKET_SIGNING_LABEL = "browser-ticket-v1";
/** Tickets the worker mints for the host never live longer than this. */
export const BROWSER_TICKET_MAX_TTL_S = 60;

/**
 * One ticket authorizes one kind of host request. HTTP: `Authorization: Bearer <ticket>`;
 * WebSocket (`stream`): the ticket is the one `Sec-WebSocket-Protocol` value.
 */
export const BROWSER_TICKET_OPS = [
  /** `GET /health` → `{ ok, host_session_id, users: [{ user_id, resolver_rules }] }`. */
  "health",
  /** `POST /users/:u/start`. */
  "start",
  /** `GET /users/:u/state`. */
  "state",
  /** `POST /users/:u/stop`. */
  "stop",
  /** `POST /users/:u/forget-site`. */
  "forget_site",
  /** `GET /users/:u/tabs`, `POST /users/:u/tabs`, `DELETE /users/:u/tabs/:t`, `POST /users/:u/tabs/:t/navigate`. */
  "tabs",
  /** `POST /users/:u/agent`. */
  "agent",
  /** `GET /users/:u/tabs/:t/site-cookies`. */
  "site_cookies",
  /** `GET /stream?tab=<t>` WebSocket upgrade; single-use. */
  "stream",
] as const;
export type BrowserTicketOp = (typeof BROWSER_TICKET_OPS)[number];

export interface BrowserTicketClaims {
  aud: typeof BROWSER_TICKET_AUDIENCE;
  op: BrowserTicketOp;
  user_id: string | null;
  project_id: string;
  tab_id?: string;
  exp: number;
  jti: string;
}

const TICKET_SHAPE = /^[A-Za-z0-9_-]{1,1024}\.[A-Za-z0-9_-]{43}$/;

function sign(key: Uint8Array, claims: string): Buffer {
  return createHmac("sha256", key).update(`${BROWSER_TICKET_SIGNING_LABEL}.${claims}`).digest();
}

function isOp(value: unknown): value is BrowserTicketOp {
  return typeof value === "string" && (BROWSER_TICKET_OPS as readonly string[]).includes(value);
}

export function encodeBrowserTicket(
  key: Uint8Array,
  input: { op: BrowserTicketOp; userId: string | null; projectId: string; tabId?: string },
  nowMs: number,
  ttlS: number = BROWSER_TICKET_MAX_TTL_S,
): string {
  if ((input.userId === null) !== (input.op === "health")) throw new Error("Browser ticket user does not fit its op");
  if (input.userId !== null && !isBrowserUuid(input.userId)) throw new Error("Invalid browser ticket user");
  if (!isBrowserUuid(input.projectId)) throw new Error("Invalid browser ticket project");
  if (input.tabId !== undefined && !isBrowserUuid(input.tabId)) throw new Error("Invalid browser ticket tab");
  if (!Number.isInteger(ttlS) || ttlS < 1 || ttlS > BROWSER_TICKET_MAX_TTL_S) throw new Error("Invalid ticket ttl");
  const claims: BrowserTicketClaims = {
    aud: BROWSER_TICKET_AUDIENCE,
    op: input.op,
    user_id: input.userId,
    project_id: input.projectId,
    ...(input.tabId ? { tab_id: input.tabId } : {}),
    exp: Math.floor(nowMs / 1000) + ttlS,
    jti: randomUUID(),
  };
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${body}.${sign(key, body).toString("base64url")}`;
}

interface BrowserTicketExpectation {
  op: BrowserTicketOp;
  projectId: string;
  /** The user the request path names; null only for `health`. */
  userId: string | null;
  /** Required when the request names a tab. */
  tabId?: string;
}

/** The claims when the ticket is signed by `key`, unexpired, and bound to exactly `expect`; else null. */
export function verifyBrowserTicket(
  key: Uint8Array,
  ticket: string,
  expect: BrowserTicketExpectation,
  nowMs: number,
): BrowserTicketClaims | null {
  if (!TICKET_SHAPE.test(ticket)) return null;
  const [body = "", signature = ""] = ticket.split(".");
  const expected = sign(key, body);
  const provided = Buffer.from(signature, "base64url");
  if (provided.byteLength !== expected.byteLength || !timingSafeEqual(provided, expected)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  const nowS = Math.floor(nowMs / 1000);
  if (c.aud !== BROWSER_TICKET_AUDIENCE || !isOp(c.op) || c.op !== expect.op) return null;
  if (c.project_id !== expect.projectId || c.user_id !== expect.userId) return null;
  if (c.user_id !== null && !isBrowserUuid(c.user_id)) return null;
  if ((c.user_id === null) !== (c.op === "health")) return null;
  if (expect.tabId !== undefined ? c.tab_id !== expect.tabId : c.tab_id !== undefined) return null;
  if (typeof c.exp !== "number" || !Number.isInteger(c.exp) || c.exp <= nowS) return null;
  if (c.exp > nowS + BROWSER_TICKET_MAX_TTL_S) return null;
  if (!isBrowserUuid(c.jti)) return null;
  return {
    aud: BROWSER_TICKET_AUDIENCE,
    op: c.op,
    user_id: c.user_id,
    project_id: c.project_id,
    ...(typeof c.tab_id === "string" ? { tab_id: c.tab_id } : {}),
    exp: c.exp,
    jti: c.jti,
  };
}

/** Remembers single-use `jti`s until their tickets expire; `accept` is false for a replay. */
export class BrowserTicketReplayGuard {
  private readonly seen = new Map<string, number>();

  accept(claims: Pick<BrowserTicketClaims, "jti" | "exp">, nowMs: number): boolean {
    const nowS = Math.floor(nowMs / 1000);
    for (const [jti, exp] of this.seen) if (exp <= nowS) this.seen.delete(jti);
    if (this.seen.has(claims.jti)) return false;
    this.seen.set(claims.jti, claims.exp);
    return true;
  }
}
