/**
 * HTTP client for one running browser host, reached at its published Vercel
 * route. Every request carries a fresh ticket bound to its op, user and tab;
 * tickets and bodies are never logged. Host failures arrive as
 * `{ code, message }` with a `BROWSER_ERROR_CODES` code and become
 * `BrowserError`s with that code and its plain message; anything else is
 * `browser_unavailable`.
 */
import {
  BROWSER_ERROR_CODES,
  type BrowserAgentOp,
  type BrowserErrorCode,
  type BrowserTabWire,
} from "@/shared/browser-contract.ts";
import {
  BROWSER_ERROR_MESSAGES,
  type BrowserCookie,
  BrowserError,
  type BrowserLoginForStart,
  type BrowserNavigation,
  type BrowserState,
} from "./service-contract.ts";
import type { BrowserTicketMinter } from "./tickets.ts";

const DEFAULT_TIMEOUT_MS = 15_000;
const START_TIMEOUT_MS = 60_000;
/** An agent `wait` may take 30 s on the host. */
const AGENT_TIMEOUT_MS = 45_000;

export interface BrowserHostHealth {
  host_session_id: string;
  /** The host's `BROWSER_HOST_PROTOCOL`; absent on hosts from before protocols existed. */
  protocol?: number;
  /** Every person whose browser runs, with the resolver rules it was started with. */
  users: Array<{ user_id: string; resolver_rules: string[] }>;
}

export interface BrowserHostStartBody {
  state: BrowserState | null;
  shared_logins: BrowserLoginForStart[];
  locale: string;
  timezone: string;
  resolver_rules: string[];
  viewport: { width: number; height: number };
}

export interface BrowserHostAgentResult {
  tab: BrowserTabWire | null;
  text?: string;
  image_base64?: string;
  tabs?: BrowserTabWire[];
}

export interface BrowserHostClient {
  readonly baseUrl: string;
  health(): Promise<BrowserHostHealth>;
  start(userId: string, body: BrowserHostStartBody): Promise<{ tabs: BrowserTabWire[] }>;
  state(userId: string): Promise<BrowserState>;
  stop(userId: string): Promise<void>;
  forgetSite(userId: string, site: string): Promise<void>;
  /** Injects other members' shared logins into a running browser (same rules as at start). */
  addSharedLogins(userId: string, logins: BrowserLoginForStart[]): Promise<void>;
  listTabs(userId: string): Promise<BrowserTabWire[]>;
  openTab(userId: string, url: string): Promise<BrowserTabWire>;
  closeTab(userId: string, tabId: string): Promise<void>;
  navigate(userId: string, tabId: string, to: BrowserNavigation): Promise<BrowserTabWire>;
  agent(
    userId: string,
    input: { op: BrowserAgentOp; tab_id?: string; args: Record<string, unknown> },
  ): Promise<BrowserHostAgentResult>;
  /** The person's own cookies for `site` (the registrable domain the worker computed, subdomains included). */
  siteCookies(userId: string, tabId: string, site: string): Promise<{ site: string; cookies: BrowserCookie[] }>;
  /** The WebSocket URL and its one-time ticket (the `Sec-WebSocket-Protocol` value). */
  stream(userId: string, tabId: string): { url: string; protocol: string };
}

export type BrowserHostFetch = (url: string, init: RequestInit) => Promise<Response>;

function isErrorCode(value: unknown): value is BrowserErrorCode {
  return typeof value === "string" && (BROWSER_ERROR_CODES as readonly string[]).includes(value);
}

/**
 * The host's failure as a `BrowserError`: its code passes through unchanged
 * (`browser_address_blocked` included); the message is the plain one for that
 * code, never the host's own text. The HTTP status stays in `details` for logs.
 */
async function hostError(response: Response): Promise<BrowserError> {
  if (response.status === 401) {
    return new BrowserError("browser_unauthorized", BROWSER_ERROR_MESSAGES.browser_unauthorized, { status: 401 });
  }
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const code = isErrorCode(record.code) ? record.code : "browser_unavailable";
  return new BrowserError(code, BROWSER_ERROR_MESSAGES[code], { status: response.status });
}

export function createBrowserHostClient(input: {
  /** The host route origin, `https://<sub>.vercel.run/`. */
  baseUrl: string;
  tickets: BrowserTicketMinter;
  fetch?: BrowserHostFetch;
}): BrowserHostClient {
  const origin = new URL(input.baseUrl);
  const doFetch: BrowserHostFetch = input.fetch ?? ((url, init) => fetch(url, init));

  async function call<T>(request: {
    method: "GET" | "POST" | "DELETE";
    path: string;
    ticket: string;
    body?: unknown;
    timeoutMs?: number;
  }): Promise<T> {
    const url = new URL(request.path, origin).toString();
    let response: Response;
    try {
      response = await doFetch(url, {
        method: request.method,
        headers: {
          Authorization: `Bearer ${request.ticket}`,
          ...(request.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}),
        signal: AbortSignal.timeout(request.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        redirect: "error",
      });
    } catch (error) {
      if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new BrowserError("browser_timeout", BROWSER_ERROR_MESSAGES.browser_timeout);
      }
      throw new BrowserError("browser_unavailable", BROWSER_ERROR_MESSAGES.browser_unavailable);
    }
    if (!response.ok) throw await hostError(response);
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  const user = (userId: string) => `/users/${encodeURIComponent(userId)}`;
  const tab = (userId: string, tabId: string) => `${user(userId)}/tabs/${encodeURIComponent(tabId)}`;
  const mint = input.tickets.mint;

  return {
    baseUrl: origin.toString(),
    health: () => call({ method: "GET", path: "/health", ticket: mint({ op: "health", userId: null }) }),
    start: (userId, body) =>
      call({
        method: "POST",
        path: `${user(userId)}/start`,
        ticket: mint({ op: "start", userId }),
        body,
        timeoutMs: START_TIMEOUT_MS,
      }),
    state: (userId) => call({ method: "GET", path: `${user(userId)}/state`, ticket: mint({ op: "state", userId }) }),
    stop: (userId) => call({ method: "POST", path: `${user(userId)}/stop`, ticket: mint({ op: "stop", userId }) }),
    forgetSite: (userId, site) =>
      call({
        method: "POST",
        path: `${user(userId)}/forget-site`,
        ticket: mint({ op: "forget_site", userId }),
        body: { site },
      }),
    addSharedLogins: (userId, logins) =>
      call({
        method: "POST",
        path: `${user(userId)}/shared-logins`,
        ticket: mint({ op: "start", userId }),
        body: { shared_logins: logins },
      }),
    listTabs: async (userId) =>
      (
        await call<{ tabs: BrowserTabWire[] }>({
          method: "GET",
          path: `${user(userId)}/tabs`,
          ticket: mint({ op: "tabs", userId }),
        })
      ).tabs,
    openTab: async (userId, url) =>
      (
        await call<{ tab: BrowserTabWire }>({
          method: "POST",
          path: `${user(userId)}/tabs`,
          ticket: mint({ op: "tabs", userId }),
          body: { url },
        })
      ).tab,
    closeTab: (userId, tabId) =>
      call({ method: "DELETE", path: tab(userId, tabId), ticket: mint({ op: "tabs", userId, tabId }) }),
    navigate: async (userId, tabId, to) =>
      (
        await call<{ tab: BrowserTabWire }>({
          method: "POST",
          path: `${tab(userId, tabId)}/navigate`,
          ticket: mint({ op: "tabs", userId, tabId }),
          body: to,
        })
      ).tab,
    agent: (userId, body) =>
      call({
        method: "POST",
        path: `${user(userId)}/agent`,
        ticket: mint({ op: "agent", userId, ...(body.tab_id ? { tabId: body.tab_id } : {}) }),
        body,
        timeoutMs: AGENT_TIMEOUT_MS,
      }),
    siteCookies: (userId, tabId, site) =>
      call({
        method: "GET",
        path: `${tab(userId, tabId)}/site-cookies?site=${encodeURIComponent(site)}`,
        ticket: mint({ op: "site_cookies", userId, tabId }),
      }),
    stream: (userId, tabId) => {
      const url = new URL(`/stream?tab=${encodeURIComponent(tabId)}`, origin);
      url.protocol = "wss:";
      return { url: url.toString(), protocol: mint({ op: "stream", userId, tabId }) };
    },
  };
}
