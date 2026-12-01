/**
 * The live stream of one browser tab: viewer ⇄ worker ⇄ browser host.
 *
 *   GET /projects/:projectId/browser/tabs/:tabId/stream   (WebSocket upgrade)
 *
 * The upgrade requires, in order: an allowed `Origin` (the app, desktop and
 * iOS shells; this is the cross-site WebSocket hijacking guard), a signed-in
 * session, read access to the project, and the tab being in the caller's own
 * browser. The worker then dials the host's `/stream` with a fresh single-use
 * stream ticket as the one `Sec-WebSocket-Protocol` value and pipes both ways.
 *
 * Frames pass through untouched, with a bounded socket byte window and one newest
 * pending frame. Controls retain their order around surviving frames. Drain sends
 * the final pending frame so a still page never stays stale. Host text is read to
 * record `navigated` pages into history. Tickets and frames are never logged.
 * Only a viewer the app shows counts as using the browser: a `visible: false`
 * message (a hidden tab) ends its activity until `visible: true`, so a tab left
 * open in the background never keeps the project's computer awake.
 * A ping goes out every 20 s; a draining worker closes with 4001
 * `server_restart` and the app reconnects to the other worker at once.
 * Streams are not SSE: they never count toward SSE connection bookkeeping.
 * Upgrades pass the API's per-address rate limit, and a failure while
 * preparing one answers a JSON error instead of escaping the server.
 */
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { type AuthContext, extractBearerTokenCandidates, reloadAuthContext } from "@/api/middleware/auth.ts";
import { isAllowedCorsOrigin } from "@/api/middleware/cors.ts";
import { jsonResponse } from "@/api/utils.ts";
import { BrowserError, type BrowserService } from "@/browser/service-contract.ts";
import { hasConnectTokenPrefix } from "@/connect/tokens.ts";
import type { PgPool } from "@/db/pool.ts";
import { accessRoleAllows, resolveProjectAccess } from "@/projects/collaboration.ts";
import { BROWSER_STREAM_CLOSE, BROWSER_VIEWER_MESSAGE_MAX_BYTES, isBrowserTabId } from "@/shared/browser-contract.ts";
import { createLogger } from "@/shared/logger.ts";
import { browserErrorResponse } from "./browser.ts";

const log = createLogger("browser-stream");

const STREAM_PATH = /^\/projects\/([0-9a-f-]{36})\/browser\/tabs\/([0-9a-f-]{36})\/stream$/i;
const BROWSER_STREAM_PING_MS = 20_000;
/** Retained controls are bounded independently of the one newest pending frame. */
const VIEWER_CONTROL_BACKLOG_BYTES = 64 * 1024;
/** Keep the socket queue within this window; an oversized frame may send only when empty. */
const VIEWER_SEND_WINDOW_BYTES = 256 * 1024;
/**
 * A viewer too slow to take its controls is closed with WebSocket 1013 ("try
 * again later"), not a 4xxx code: the app then reconnects with backoff instead of
 * treating it as a lost browser host and starting the browser again.
 */
const VIEWER_TOO_SLOW_CLOSE = 1013;
/** Viewer messages kept while the host leg is still connecting. */
const PENDING_VIEWER_MESSAGES = 64;
const BROWSER_STREAM_RESTART_REASON = "server_restart";
/** A `visible` message is tiny; anything longer is some other message and is not parsed. */
const VISIBLE_MESSAGE_MAX_LENGTH = 64;

/** The client side of the host leg; Bun's global `WebSocket` in production. */
export interface HostSocket {
  readonly readyState: number;
  binaryType: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string | ArrayBufferLike | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface BrowserStreamRuntime {
  service: Pick<BrowserService, "openStream">;
  attachViewer(projectId: string, userId: string): () => void;
  noteViewerInput(projectId: string, userId: string): void;
  recordNavigation(projectId: string, userId: string, url: string, title: string): void;
  noteNewTab(projectId: string, userId: string): void;
}

export interface BrowserStreamSocketData {
  projectId: string;
  userId: string;
  /** Host leg target and its one-time ticket; consumed in `open`. */
  dial: { url: string; protocol: string } | null;
  upstream: HostSocket | null;
  pending: Array<string | Uint8Array>;
  /** Tabs this stream has heard of; a `tab` message for any other is a page-opened tab. */
  knownTabs: Set<string>;
  /** The last page title written to history per URL by this stream (titles often arrive after the navigation). */
  recordedTitles: Map<string, string>;
  /** Ends this viewer's activity; null while the app hides it (or once it closed). */
  detachViewer: (() => void) | null;
  /** The app's last `visible` message; a viewer is visible until told otherwise. */
  visible: boolean;
  pingTimer: ReturnType<typeof setInterval> | null;
  /** Ordered controls and at most one newest unsent frame. */
  outgoing: Array<string | Uint8Array>;
  controlBytes: number;
  blocked: boolean;
}

interface BrowserStreamRelayDeps {
  pool: Pick<PgPool, "query">;
  runtime: BrowserStreamRuntime;
  isShuttingDown?: () => boolean;
  /** The API's request rate limit: the 429 to answer, or null. */
  rateLimit?: (req: Request) => Promise<Response | null>;
  /** Test seams. */
  authenticate?: (req: Request) => Promise<AuthContext | null>;
  canReadProject?: (ctx: AuthContext, projectId: string) => Promise<boolean>;
  dialHost?: (url: string, protocol: string) => HostSocket;
}

const OPEN = 1;

function refuse(status: number, code: string, error: string): Response {
  return jsonResponse({ error, code }, status);
}

export function createBrowserStreamRelay(deps: BrowserStreamRelayDeps) {
  const sockets = new Set<ServerWebSocket<BrowserStreamSocketData>>();
  const authenticate =
    deps.authenticate ??
    (async (req: Request): Promise<AuthContext | null> => {
      for (const { token } of extractBearerTokenCandidates(req)) {
        if (hasConnectTokenPrefix(token)) return null;
        const ctx = await reloadAuthContext(deps.pool as PgPool, token);
        if (ctx) return ctx;
      }
      return null;
    });
  const canReadProject =
    deps.canReadProject ??
    (async (ctx: AuthContext, projectId: string) => {
      if (!ctx.teamId) return false;
      const access = await resolveProjectAccess(deps.pool, projectId, ctx);
      return !!access && access.role !== "none" && accessRoleAllows(access.role, "view");
    });
  const dialHost =
    deps.dialHost ?? ((url: string, protocol: string) => new WebSocket(url, [protocol]) as unknown as HostSocket);

  function shouldUpgrade(req: Request, url: URL): boolean {
    return (
      req.method === "GET" &&
      req.headers.get("upgrade")?.toLowerCase() === "websocket" &&
      STREAM_PATH.test(url.pathname)
    );
  }

  /** Runs the upgrade checks; undefined once the socket is upgraded, else the refusal. */
  async function upgrade(
    server: Pick<Server<BrowserStreamSocketData>, "upgrade">,
    req: Request,
    url: URL,
  ): Promise<Response | undefined> {
    try {
      return await checkedUpgrade(server, req, url);
    } catch (error) {
      log.error("browser stream upgrade failed", { error: error instanceof Error ? error.name : typeof error });
      return refuse(500, "INTERNAL_ERROR", "The browser stream could not be opened");
    }
  }

  async function checkedUpgrade(
    server: Pick<Server<BrowserStreamSocketData>, "upgrade">,
    req: Request,
    url: URL,
  ): Promise<Response | undefined> {
    const match = STREAM_PATH.exec(url.pathname);
    const projectId = match?.[1]?.toLowerCase() ?? "";
    const tabId = match?.[2]?.toLowerCase() ?? "";
    if (!isBrowserTabId(tabId)) return refuse(404, "NOT_FOUND", "Not Found");
    const origin = req.headers.get("origin");
    if (!origin || !isAllowedCorsOrigin(origin)) return refuse(403, "forbidden_origin", "Origin not allowed");
    if (deps.isShuttingDown?.()) return refuse(503, "server_restart", "Reconnect");
    const limited = await deps.rateLimit?.(req);
    if (limited) return limited;
    const ctx = await authenticate(req);
    if (!ctx) return refuse(401, "UNAUTHORIZED", "Authentication required");
    if (!(await canReadProject(ctx, projectId))) return refuse(404, "NOT_FOUND", "Not Found");
    let dial: { url: string; protocol: string };
    try {
      dial = await deps.runtime.service.openStream({ projectId, userId: ctx.userId, tabId });
    } catch (error) {
      if (error instanceof BrowserError) return browserErrorResponse(error);
      throw error;
    }
    const data: BrowserStreamSocketData = {
      projectId,
      userId: ctx.userId,
      dial,
      upstream: null,
      pending: [],
      knownTabs: new Set([tabId]),
      recordedTitles: new Map(),
      detachViewer: null,
      visible: true,
      pingTimer: null,
      outgoing: [],
      controlBytes: 0,
      blocked: false,
    };
    return server.upgrade(req, { data }) ? undefined : refuse(400, "upgrade_failed", "WebSocket upgrade failed");
  }

  function closeViewer(ws: ServerWebSocket<BrowserStreamSocketData>, code: number, reason?: string): void {
    sockets.delete(ws);
    ws.data.outgoing.length = 0;
    ws.data.controlBytes = 0;
    ws.data.blocked = true;
    try {
      ws.close(code, reason);
    } catch (error) {
      log.debug("browser viewer socket already closed", { error: String(error) });
    }
  }

  /** The `value` of a viewer's `visible` message, or null for any other message. */
  function visibleValue(message: string): boolean | null {
    if (message.length > VISIBLE_MESSAGE_MAX_LENGTH || !message.includes('"visible"')) return null;
    try {
      const parsed = JSON.parse(message) as { type?: unknown; value?: unknown };
      return parsed.type === "visible" && typeof parsed.value === "boolean" ? parsed.value : null;
    } catch {
      return null;
    }
  }

  /** A viewer counts toward the person's activity only while the app shows it. */
  function setVisible(ws: ServerWebSocket<BrowserStreamSocketData>, visible: boolean): void {
    ws.data.visible = visible;
    if (!visible) {
      ws.data.detachViewer?.();
      ws.data.detachViewer = null;
    } else if (!ws.data.detachViewer) {
      ws.data.detachViewer = deps.runtime.attachViewer(ws.data.projectId, ws.data.userId);
    }
  }

  function onHostText(ws: ServerWebSocket<BrowserStreamSocketData>, text: string): void {
    try {
      const message = JSON.parse(text) as {
        type?: unknown;
        url?: unknown;
        title?: unknown;
        tab?: { tab_id?: unknown; url?: unknown; title?: unknown };
      };
      const tabId = message.type === "tab" ? message.tab?.tab_id : undefined;
      if (isBrowserTabId(tabId) && !ws.data.knownTabs.has(tabId.toLowerCase())) {
        ws.data.knownTabs.add(tabId.toLowerCase());
        deps.runtime.noteNewTab(ws.data.projectId, ws.data.userId);
      }
      if (message.type === "navigated" && typeof message.url === "string") {
        const title = typeof message.title === "string" ? message.title : "";
        ws.data.recordedTitles.set(message.url, title);
        deps.runtime.recordNavigation(ws.data.projectId, ws.data.userId, message.url, title);
      }
      // A page's title often lands after its navigation was recorded: name the history entry once it does.
      const tab = message.type === "tab" ? message.tab : undefined;
      if (
        typeof tab?.url === "string" &&
        typeof tab.title === "string" &&
        tab.title.trim() &&
        ws.data.recordedTitles.get(tab.url) !== tab.title
      ) {
        ws.data.recordedTitles.set(tab.url, tab.title);
        deps.runtime.recordNavigation(ws.data.projectId, ws.data.userId, tab.url, tab.title);
      }
    } catch {
      // Not JSON: still relayed; there is simply nothing to record.
    }
    enqueue(ws, text);
  }

  /** Bun -1 accepted the message into its buffer; only 0 needs a drain before retrying. */
  function flushViewer(ws: ServerWebSocket<BrowserStreamSocketData>): void {
    const data = ws.data;
    if (!sockets.has(ws) || data.blocked) return;
    while (data.outgoing.length) {
      const message = data.outgoing[0];
      if (message === undefined) return;
      const buffered = ws.getBufferedAmount();
      const size = typeof message === "string" ? Buffer.byteLength(message) : message.byteLength;
      // One oversized frame must still make progress, but never joins queued bytes.
      if (buffered > 0 && buffered + size > VIEWER_SEND_WINDOW_BYTES) return;
      const result = ws.send(message);
      if (result === 0) {
        data.blocked = true;
        return;
      }
      data.outgoing.shift();
      if (typeof message === "string") data.controlBytes -= size;
    }
  }

  function enqueue(ws: ServerWebSocket<BrowserStreamSocketData>, message: string | Uint8Array): void {
    if (!sockets.has(ws)) return;
    const data = ws.data;
    if (typeof message === "string") {
      data.controlBytes += Buffer.byteLength(message);
    } else {
      // Removing the old frame and appending the new one keeps retained controls
      // on their original side of the retained frame, even across navigation.
      const previous = data.outgoing.findIndex((item) => typeof item !== "string");
      if (previous !== -1) data.outgoing.splice(previous, 1);
    }
    data.outgoing.push(message);
    flushViewer(ws);
    // The cap bounds controls left unsent, so one large control (a long page
    // address) still goes out to a viewer that is keeping up.
    if (data.controlBytes > VIEWER_CONTROL_BACKLOG_BYTES) closeViewer(ws, VIEWER_TOO_SLOW_CLOSE, "too slow");
  }

  const websocketHandler: WebSocketHandler<BrowserStreamSocketData> = {
    // A file chooser answer carries the picked files, so the cap fits the file chooser budget.
    maxPayloadLength: BROWSER_VIEWER_MESSAGE_MAX_BYTES,
    // Bun's default, pinned: JPEG is already compressed, so deflate would only cost CPU per frame.
    perMessageDeflate: false,
    // The app pings through the relay; our own ping below keeps proxies from idling the socket out.
    idleTimeout: 120,
    sendPings: false,
    open(ws) {
      sockets.add(ws);
      const dial = ws.data.dial;
      ws.data.dial = null;
      if (!dial) return closeViewer(ws, BROWSER_STREAM_CLOSE.hostGone);
      if (ws.data.visible) ws.data.detachViewer = deps.runtime.attachViewer(ws.data.projectId, ws.data.userId);
      ws.data.pingTimer = setInterval(() => {
        if (deps.isShuttingDown?.())
          return closeViewer(ws, BROWSER_STREAM_CLOSE.serverRestart, BROWSER_STREAM_RESTART_REASON);
        ws.ping();
      }, BROWSER_STREAM_PING_MS);
      ws.data.pingTimer.unref?.();
      const upstream = dialHost(dial.url, dial.protocol);
      upstream.binaryType = "arraybuffer";
      ws.data.upstream = upstream;
      upstream.onopen = () => {
        for (const message of ws.data.pending.splice(0)) upstream.send(message);
      };
      upstream.onmessage = (event) => {
        if (typeof event.data === "string") return onHostText(ws, event.data);
        const bytes = event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : (event.data as Uint8Array);
        enqueue(ws, bytes);
      };
      upstream.onclose = (event) => {
        const code = event.code >= 4000 && event.code <= 4999 ? event.code : BROWSER_STREAM_CLOSE.hostGone;
        closeViewer(ws, code);
      };
      upstream.onerror = () => closeViewer(ws, BROWSER_STREAM_CLOSE.hostGone);
    },
    drain(ws) {
      ws.data.blocked = false;
      flushViewer(ws);
    },
    message(ws, message) {
      const visible = typeof message === "string" ? visibleValue(message) : null;
      if (visible !== null) setVisible(ws, visible);
      else if (ws.data.visible) deps.runtime.noteViewerInput(ws.data.projectId, ws.data.userId);
      const payload = typeof message === "string" ? message : new Uint8Array(message);
      const upstream = ws.data.upstream;
      if (upstream?.readyState === OPEN) return upstream.send(payload);
      ws.data.pending.push(payload);
      if (ws.data.pending.length > PENDING_VIEWER_MESSAGES) ws.data.pending.shift();
    },
    close(ws) {
      sockets.delete(ws);
      ws.data.outgoing.length = 0;
      ws.data.pending.length = 0;
      ws.data.controlBytes = 0;
      ws.data.blocked = false;
      if (ws.data.pingTimer) clearInterval(ws.data.pingTimer);
      ws.data.pingTimer = null;
      ws.data.detachViewer?.();
      ws.data.detachViewer = null;
      const upstream = ws.data.upstream;
      ws.data.upstream = null;
      if (upstream) {
        upstream.onclose = null;
        upstream.onmessage = null;
        upstream.close(1000);
      }
    },
  };

  return {
    shouldUpgrade,
    upgrade,
    websocketHandler,
    /** Worker stop: every viewer reconnects to the other worker. */
    closeAll(): void {
      for (const ws of [...sockets]) closeViewer(ws, BROWSER_STREAM_CLOSE.serverRestart, BROWSER_STREAM_RESTART_REASON);
    },
    get size(): number {
      return sockets.size;
    },
  };
}

export type BrowserStreamRelay = ReturnType<typeof createBrowserStreamRelay>;
