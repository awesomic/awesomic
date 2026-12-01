/**
 * The host's one public listener (`BROWSER_HOST_PORT`, published by the
 * worker). Every request carries a worker ticket (`browser/ticket-format.ts`,
 * the worker's own import-free module) — `Authorization: Bearer` for HTTP, the one
 * `Sec-WebSocket-Protocol` value for the stream, echoed back on upgrade —
 * bound to the route's op, the path's user and the tab it acts on. Anything
 * else gets 401 with no body. Routes and payloads match the worker's
 * `browser/host-client.ts`.
 */
import type { Server, ServerWebSocket } from "bun";
import {
  type BrowserTicketClaims,
  type BrowserTicketOp,
  BrowserTicketReplayGuard,
  verifyBrowserTicket,
} from "@/browser/ticket-format.ts";
import {
  BROWSER_HOST_PORT,
  BROWSER_HOST_PROTOCOL,
  BROWSER_STREAM_CLOSE,
  BROWSER_VIEWER_MESSAGE_MAX_BYTES,
  isBrowserTabId,
  isBrowserUuid,
} from "@/shared/browser-contract.ts";
import { HostError, hostErrorStatus, typedHostError } from "./errors.ts";
import type { BrowserHost } from "./host.ts";
import type { Viewer } from "./stream.ts";
import { MAX_BODY_BYTES, parseLogins, parseSite, parseStartBody } from "./wire.ts";

/** The agent route reads its tab from the body before the ticket check; it stays small. */
const MAX_AGENT_BODY_BYTES = 64 * 1024;
const NAVIGATE_ACTIONS = ["back", "forward", "reload", "stop"] as const;

/** What a request does: one of the routes below. */
type HostAction =
  | "health"
  | "start"
  | "state"
  | "stop"
  | "forget_site"
  | "shared_logins"
  | "list_tabs"
  | "open_tab"
  | "close_tab"
  | "navigate"
  | "agent"
  | "site_cookies"
  | "stream";

interface Route {
  method: string;
  pattern: RegExp;
  action: HostAction;
  op: BrowserTicketOp;
}

/** Path → action and the ticket op it needs. `:u` is group 1, `:t` group 2. */
export const HOST_ROUTES: readonly Route[] = [
  { method: "GET", pattern: /^\/health$/, action: "health", op: "health" },
  { method: "POST", pattern: /^\/users\/([^/]+)\/start$/, action: "start", op: "start" },
  { method: "GET", pattern: /^\/users\/([^/]+)\/state$/, action: "state", op: "state" },
  { method: "POST", pattern: /^\/users\/([^/]+)\/stop$/, action: "stop", op: "stop" },
  { method: "POST", pattern: /^\/users\/([^/]+)\/forget-site$/, action: "forget_site", op: "forget_site" },
  // A login shared while the browser runs goes through the start injection path, so it needs the start op.
  { method: "POST", pattern: /^\/users\/([^/]+)\/shared-logins$/, action: "shared_logins", op: "start" },
  { method: "GET", pattern: /^\/users\/([^/]+)\/tabs$/, action: "list_tabs", op: "tabs" },
  { method: "POST", pattern: /^\/users\/([^/]+)\/tabs$/, action: "open_tab", op: "tabs" },
  { method: "DELETE", pattern: /^\/users\/([^/]+)\/tabs\/([^/]+)$/, action: "close_tab", op: "tabs" },
  { method: "POST", pattern: /^\/users\/([^/]+)\/tabs\/([^/]+)\/navigate$/, action: "navigate", op: "tabs" },
  { method: "POST", pattern: /^\/users\/([^/]+)\/agent$/, action: "agent", op: "agent" },
  {
    method: "GET",
    pattern: /^\/users\/([^/]+)\/tabs\/([^/]+)\/site-cookies$/,
    action: "site_cookies",
    op: "site_cookies",
  },
  { method: "GET", pattern: /^\/stream$/, action: "stream", op: "stream" },
  { method: "GET", pattern: /^\/users\/([^/]+)\/stream$/, action: "stream", op: "stream" },
];

interface MatchedRoute {
  action: HostAction;
  op: BrowserTicketOp;
  /** Path user; null for `/health` and the user-less `/stream`. */
  userId: string | null;
  /** Path tab (or the stream's `?tab=`); null when the route names none. */
  tabId: string | null;
}

/**
 * The route a request names, or null. Path ids must be uuids (`isBrowserUuid`,
 * as the worker mints them) and are compared lowercase: the ticket binds them
 * in that form, and the person's VM user is derived from it.
 */
export function matchRoute(method: string, url: URL): MatchedRoute | null {
  for (const route of HOST_ROUTES) {
    if (route.method !== method) continue;
    const match = route.pattern.exec(url.pathname);
    if (!match) continue;
    const userId = match[1] ?? null;
    const tabId = route.action === "stream" ? url.searchParams.get("tab") : (match[2] ?? null);
    if (userId !== null && !isBrowserUuid(userId)) return null;
    if (tabId !== null && !isBrowserTabId(tabId)) return null;
    if (route.action === "stream" && tabId === null) return null;
    return {
      action: route.action,
      op: route.op,
      userId: userId?.toLowerCase() ?? null,
      tabId: tabId?.toLowerCase() ?? null,
    };
  }
  return null;
}

/** The unverified `user_id` a ticket names; only used to choose what to verify it against. */
export function claimedUser(ticket: string): string | null {
  try {
    const claims = JSON.parse(Buffer.from(ticket.split(".")[0] ?? "", "base64url").toString("utf8")) as {
      user_id?: unknown;
    };
    return isBrowserUuid(claims.user_id) ? claims.user_id.toLowerCase() : null;
  } catch {
    // An unreadable ticket fails verification anyway.
    return null;
  }
}

interface StreamData {
  userId: string;
  tabId: string;
  viewer: Viewer | null;
}

const unauthorized = () => new Response(null, { status: 401 });

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

export function errorResponse(error: unknown, action: HostAction): Response {
  const typed = typedHostError(error);
  if (typed) return json({ code: typed.code, message: typed.message }, hostErrorStatus(typed.code));
  // Messages can carry page URLs; only the kind of failure is logged.
  console.error("browser-host: request failed", action, error instanceof Error ? error.name : "unknown");
  return json({ code: "browser_unavailable", message: "The browser failed." }, 500);
}

async function readJson(req: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new HostError("browser_op_not_allowed", "Request body is too large.");
  const bytes = await req.arrayBuffer();
  if (bytes.byteLength > maxBytes) throw new HostError("browser_op_not_allowed", "Request body is too large.");
  if (bytes.byteLength === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new HostError("browser_op_not_allowed", "Request body is not JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HostError("browser_op_not_allowed", "Request body must be an object.");
  }
  return parsed as Record<string, unknown>;
}

function bearer(header: string | null): string | null {
  if (!header?.startsWith("Bearer ")) return null;
  return header.slice("Bearer ".length).trim() || null;
}

interface HostServerOptions {
  host: BrowserHost;
  key: Uint8Array;
  projectId: string;
  hostSessionId: string;
  port?: number;
  now?: () => number;
}

export function startHostServer(options: HostServerOptions): Server<StreamData> {
  const { host, key, projectId, hostSessionId } = options;
  const now = options.now ?? Date.now;
  const replay = new BrowserTicketReplayGuard();

  const verify = (ticket: string | null, op: BrowserTicketOp, userId: string | null, tabId: string | null) =>
    ticket ? verifyBrowserTicket(key, ticket, { op, projectId, userId, ...(tabId ? { tabId } : {}) }, now()) : null;

  async function handle(route: MatchedRoute, body: Record<string, unknown>): Promise<Response> {
    const userId = route.userId ?? "";
    const tabId = route.tabId ?? "";
    switch (route.action) {
      case "health":
        return json({ ok: true, protocol: BROWSER_HOST_PROTOCOL, host_session_id: hostSessionId, users: host.users() });
      case "start": {
        const browser = await host.start(userId, parseStartBody(body));
        return json({ tabs: browser.listTabs() });
      }
      case "state":
        return json(await host.get(userId).exportState());
      case "stop":
        await host.stop(userId);
        return json({ ok: true });
      case "forget_site":
        await host.get(userId).forgetSite(parseSite(body.site));
        return json({ ok: true });
      case "shared_logins":
        await host.get(userId).addSharedLogins(parseLogins(body.shared_logins));
        return json({ ok: true });
      case "list_tabs":
        return json({ tabs: host.get(userId).listTabs() });
      case "open_tab": {
        if (typeof body.url !== "string") throw new HostError("browser_url_not_allowed", "`url` is required.");
        return json({ tab: await host.get(userId).openTab(body.url.trim()) });
      }
      case "close_tab":
        await host.get(userId).closeTab(tabId);
        return json({ ok: true });
      case "navigate": {
        const action = NAVIGATE_ACTIONS.find((candidate) => candidate === body.action);
        const to = typeof body.url === "string" ? { url: body.url.trim() } : action ? { action } : null;
        if (!to) throw new HostError("browser_op_not_allowed", "`url` or `action` is required.");
        return json({ tab: await host.get(userId).navigate(tabId, to) });
      }
      case "agent": {
        const args = typeof body.args === "object" && body.args !== null ? (body.args as Record<string, unknown>) : {};
        const result = await host.get(userId).agentOp(body.op, route.tabId, args);
        return json({
          tab: result.tab,
          ...(result.text !== undefined ? { text: result.text } : {}),
          ...(result.tabs ? { tabs: result.tabs } : {}),
          ...(result.image ? { image_base64: Buffer.from(result.image).toString("base64") } : {}),
        });
      }
      case "site_cookies": {
        const { site, cookies } = await host.get(userId).captureSiteCookies(tabId, parseSite(body.site));
        return json({ site, cookies });
      }
      default:
        return new Response(null, { status: 404 });
    }
  }

  return Bun.serve<StreamData>({
    hostname: "0.0.0.0",
    port: options.port ?? BROWSER_HOST_PORT,
    maxRequestBodySize: MAX_BODY_BYTES,
    idleTimeout: 120,
    async fetch(req, server) {
      const url = new URL(req.url);
      const route = matchRoute(req.method, url);
      if (!route) return unauthorized();
      if (route.action === "stream") {
        const ticket = req.headers.get("sec-websocket-protocol")?.trim() ?? null;
        const userId = route.userId ?? (ticket ? claimedUser(ticket) : null);
        const claims: BrowserTicketClaims | null = userId ? verify(ticket, "stream", userId, route.tabId) : null;
        if (!claims || !ticket || !userId || !route.tabId || !replay.accept(claims, now())) return unauthorized();
        const upgraded = server.upgrade(req, {
          data: { userId, tabId: route.tabId, viewer: null },
          headers: { "Sec-WebSocket-Protocol": ticket },
        });
        return upgraded ? undefined : new Response(null, { status: 400 });
      }
      const ticket = bearer(req.headers.get("authorization"));
      let body: Record<string, unknown> = {};
      if (route.action === "agent") {
        // The ticket is bound to the body's tab, so this small body is read first.
        try {
          body = await readJson(req, MAX_AGENT_BODY_BYTES);
        } catch {
          return unauthorized();
        }
        const tab = body.tab_id;
        if (tab !== undefined && tab !== null && !isBrowserTabId(tab)) return unauthorized();
        route.tabId = typeof tab === "string" ? tab.toLowerCase() : null;
      }
      if (!verify(ticket, route.op, route.userId, route.tabId)) return unauthorized();
      try {
        if (route.action !== "agent" && req.method === "POST") body = await readJson(req, MAX_BODY_BYTES);
        // The worker names the registrable site (its public-suffix rules); the host only checks the tab is on it.
        if (route.action === "site_cookies") body = { site: url.searchParams.get("site") };
        return await handle(route, body);
      } catch (error) {
        return errorResponse(error, route.action);
      }
    },
    websocket: {
      // A file chooser answer carries the picked files.
      maxPayloadLength: BROWSER_VIEWER_MESSAGE_MAX_BYTES,
      // JPEG is already compressed; keep frame delivery off the deflate path.
      perMessageDeflate: false,
      idleTimeout: 120,
      sendPings: true,
      open(ws: ServerWebSocket<StreamData>) {
        try {
          const browser = host.get(ws.data.userId);
          ws.data.viewer = browser.attachViewer(ws.data.tabId, {
            sendBinary: (bytes) => {
              const start = performance.now();
              const result = ws.send(bytes);
              ws.data.viewer?.pacer.sent(bytes.byteLength, start, performance.now(), result);
              return result;
            },
            sendText: (text) => {
              ws.send(text);
            },
            bufferedAmount: () => ws.getBufferedAmount(),
            close: (code, reason) => ws.close(code, reason),
          });
        } catch (error) {
          const code =
            error instanceof HostError && error.code === "browser_tab_not_found"
              ? BROWSER_STREAM_CLOSE.tabNotFound
              : BROWSER_STREAM_CLOSE.hostGone;
          ws.close(code, error instanceof HostError ? error.code : "error");
        }
      },
      message(ws, message) {
        const viewer = ws.data.viewer;
        if (!viewer || typeof message !== "string") return;
        let browser: ReturnType<BrowserHost["get"]>;
        try {
          browser = host.get(ws.data.userId);
        } catch {
          ws.close(BROWSER_STREAM_CLOSE.hostGone, "browser stopped");
          return;
        }
        browser.viewerMessage(ws.data.tabId, viewer, message).catch((error: unknown) => {
          console.error("browser-host: viewer message failed", error instanceof Error ? error.name : "unknown");
        });
      },
      drain(ws) {
        const viewer = ws.data.viewer;
        if (!viewer) return;
        viewer.pacer.drained(performance.now());
        try {
          host.get(ws.data.userId).viewerDrained(ws.data.tabId, viewer);
        } catch {
          // The browser stopped; its shutdown closed this socket too.
        }
      },
      close(ws) {
        const viewer = ws.data.viewer;
        if (!viewer) return;
        try {
          host.get(ws.data.userId).detachViewer(ws.data.tabId, viewer);
        } catch {
          // The browser already stopped and dropped its viewers.
        }
      },
    },
  });
}
