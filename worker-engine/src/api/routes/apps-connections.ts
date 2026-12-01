import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { type ConnectableApp, ensureAuthConfig, upsertAppCatalogRows } from "@/apps/app-auth-config.ts";
import { findVerifiedApp } from "@/apps/app-catalog-overlay.ts";
import type { CatalogConnectLookup } from "@/apps/app-catalog-store.ts";
import { connectCodePage, connectContinuePage, connectDeadEndPage } from "@/apps/app-connect-page.ts";
import {
  type ConnectQueue,
  type ConnectStateStore,
  clearConnectCookieHeader,
  confirmCodeMatches,
  connectCookieHeader,
  cookieOpensQueue,
  issueConfirmCode,
  issueConnectCookie,
  newConnectToken,
  nextToolkit,
  type PendingConnectStep,
  readConnectCookie,
} from "@/apps/app-connect-state.ts";
import { removeComposioAccount } from "@/apps/app-connection-revoke.ts";
import type { AppConnectionRow, AppConnectionsStore } from "@/apps/app-connections-store.ts";
import { type ConnectionWire, composioUserId } from "@/apps/app-wire.ts";
import { type ComposioClient, ComposioError } from "@/apps/composio-client.ts";
import { normalizeReturnTo } from "@/auth/oauth/oauth-core.ts";
import type { PgPool } from "@/db/pool.ts";
import { ExternalServiceError, NotFoundError, ValidationError, WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { incrementFixedWindow } from "@/shared/redis-rate-limit.ts";
import { isSecureCookieRequest } from "../auth-cookies.ts";
import type { AuthContext } from "../middleware/auth.ts";
import { ALLOWED_ORIGINS } from "../middleware/cors.ts";
import { jsonResponse, readCappedBodyText, readJsonBody } from "../utils.ts";
import {
  type CustomMcpChainNetwork,
  createCustomMcpChainSteps,
  customMcpSignInCopy,
  customMcpStepLabel,
} from "./custom-mcp-oauth-chain.ts";

/** How long a concurrent Continue waits for the request issuing the link. */
const ADVANCE_WAIT_MS = 15_000;
const ADVANCE_POLL_MS = 100;

/**
 * Connect apps — Verified and Beta (Apps page → Composio hosted sign-in → back).
 *
 * The chain runs in a browser that may not be the one the person started in
 * (the iOS and desktop apps hand it to the system browser), so the app's session
 * cookie cannot be relied on. What binds the chain to the person instead:
 *
 * 1. `start` (signed in) writes a 15-min queue and a 60-s single-use handoff.
 * 2. `go?handoff=` consumes the handoff once, puts a queue-bound HttpOnly
 *    cookie in that browser and names the account (in full) before Continue.
 * 3. Each Composio link gets its own single-use 10-min `state`, holding the
 *    account id Composio issued for that link.
 * 4. `callback?state=` accepts only with that state AND either the queue's
 *    cookie or a session of the same person; a session of anyone else refuses.
 *
 *    It then reads the account at Composio, which must be ours
 *    (`studio_user_<uuid>`), for this app, the one issued, and ACTIVE.
 *
 * A chain that runs in the browser it started in is `sessionBound`: `go` and
 * `callback` also require that person's own session, so a handoff link
 * forwarded to someone else's browser can never attach their account to the
 * starter (plan §12, account linking).
 *
 * A chain handed to the system browser (`open_externally`, the iOS and desktop
 * apps) cannot rely on a session there. Whoever calls `start` controls the
 * request (an attacker's own server can claim any Origin), so being handed off
 * is never a privilege: such a chain carries a 6-digit confirmation code that
 * `start` returns only to the starter's app, and the system browser must type
 * it on our own page (a same-origin POST; the Lax cookie is not sent
 * cross-site) before the first sign-in — unless that browser already holds the
 * starter's own session. A link alone, forwarded to someone else, therefore
 * dead-ends on "enter the code shown in the Awesomic app", which they do not
 * have. Five wrong codes close the chain.
 *
 * Each queue has at most one Composio link outstanding: pressing Continue again
 * reuses it while its step is alive, and `go` is rate-limited per queue, so a
 * replayed cookie cannot mint partner accounts.
 *
 * A refused chain is closed and the account Composio created for it is removed,
 * so nothing someone else signed into stays attached to the starter's identity.
 */

export const APPS_CONNECTIONS_PATH = "/apps/connections";
export const APPS_CONNECT_START_PATH = `${APPS_CONNECTIONS_PATH}/start`;
export const APPS_CONNECT_GO_PATH = `${APPS_CONNECTIONS_PATH}/go`;
export const APPS_CONNECT_CALLBACK_PATH = `${APPS_CONNECTIONS_PATH}/callback`;
/** UI page the chain ends on. */
const CONNECTED_PAGE_PATH = "/apps/connected";
/** Browser-visible prefix in front of worker routes. */
const API_PREFIX = "/api";

const MAX_TOOLKITS_PER_START = 10;
const CONNECT_STARTS_PER_HOUR = 20;
/** `go` visits per queue (its 15-min life): Continue, reloads and a retry per app, never a link mint loop. */
const CONNECT_GO_PER_QUEUE = 30;
const CONFIRM_CODE_ATTEMPTS = 5;
/** `code=123456`, with room for form encoding noise; anything bigger is not a code. */
const CONFIRM_BODY_MAX_BYTES = 256;

const log = createLogger("apps-connections");

export interface AppsConnectionsDeps {
  pool: PgPool;
  redis: Redis;
  /** Null when Composio is not configured: every route here answers 404. */
  client: ComposioClient | null;
  store: AppConnectionsStore;
  state: ConnectStateStore;
  /** Verified overlay app, connectable catalog app, "not_connectable", or null for an unknown toolkit. */
  findApp: (toolkit: string) => Promise<CatalogConnectLookup>;
  /** APPS_CONNECT_ORIGIN: where the chain runs when it is not the app's origin. */
  connectOrigin: string | null;
  /** Fallback app origin when the request names none we serve. */
  publicAppUrl: string;
  /** Test seams for the custom app sign-in step's provider calls. */
  customMcp?: CustomMcpChainNetwork;
}

type StartError = "too_many" | "unknown_toolkit" | "not_connectable" | "bad_return_to";

function startError(error: StartError): Response {
  return jsonResponse({ error }, 400);
}

function noStoreRedirect(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store", ...headers } });
}

/** Same-origin relative path only; anything a caller could turn into an off-site redirect is refused. */
function parseReturnTo(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return null;
  return normalizeReturnTo(value) === value ? value : null;
}

/**
 * Where a chain started from this request runs. The app's origin is the
 * request's own when we serve it, else the configured public one; the chain
 * runs on APPS_CONNECT_ORIGIN when set. When the two differ the app must hand
 * the first URL to the system browser (`open_externally`), which is also what
 * the catalog reports to the iPhone app as `ios_handoff_available`.
 *
 * The Origin header only routes the chain here; it grants nothing. A handed-off
 * chain needs its confirmation code instead of a session (see the file header).
 */
export function resolveConnectOrigins(
  req: Request,
  configuredConnectOrigin: string | null,
  publicAppUrl: string,
): { appOrigin: string; connectOrigin: string; openExternally: boolean } {
  const origin = req.headers.get("origin");
  const appOrigin = origin && ALLOWED_ORIGINS.has(origin) ? origin : publicAppUrl;
  const connectOrigin = configuredConnectOrigin ?? appOrigin;
  return { appOrigin, connectOrigin, openExternally: connectOrigin !== appOrigin };
}

function toConnectionWire(row: AppConnectionRow): ConnectionWire {
  return {
    id: row.id,
    toolkit: row.toolkit,
    name: row.name,
    logo_url: row.logo_url,
    trust: findVerifiedApp(row.toolkit) ? "verified" : "beta",
    account_label: row.account_label,
    status: row.status,
    enabled: row.enabled,
    created_at: row.created_at.toISOString(),
    last_used_at: row.last_used_at?.toISOString() ?? null,
  };
}

function requireConfigured(client: ComposioClient | null, pathname: string): ComposioClient {
  if (!client) throw new NotFoundError("route", pathname);
  return client;
}

/**
 * Why this browser may not drive the chain: signed in as someone else, or — for
 * a chain that never left the starter's browser — not signed in at all.
 */
function sessionRefusal(queue: ConnectQueue, ctx: AuthContext): "other_account" | "signed_out" | null {
  if (ctx.userId) return ctx.userId === queue.userId ? null : "other_account";
  return queue.sessionBound ? "signed_out" : null;
}

/**
 * Whether this browser has proven it is the starter: their own session, or —
 * for a chain handed to the system browser — the confirmation code typed here.
 * Call after `sessionRefusal`, with the queue cookie already verified.
 */
function personProven(queue: ConnectQueue, ctx: AuthContext): boolean {
  if (ctx.userId) return ctx.userId === queue.userId;
  return !queue.sessionBound && queue.confirmed;
}

/** A form post from a page on another site; the Lax cookie already stays home, this refuses it outright. */
function crossSitePost(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  return site !== null && site !== "same-origin" && site !== "none";
}

export function createAppsConnectionsHandlers(deps: AppsConnectionsDeps) {
  const { store, state } = deps;

  /** The starter: their own session, or — for a chain handed to the system browser that typed its code — the queue cookie. */
  function browserBound(queue: ConnectQueue, queueId: string, req: Request, ctx: AuthContext): boolean {
    if (ctx.userId) return ctx.userId === queue.userId;
    return personProven(queue, ctx) && cookieOpensQueue(readConnectCookie(req), queueId, queue);
  }

  // The custom app sign-in step borrows the chain's pages, binding rule and refusal; see its module.
  const customMcp = createCustomMcpChainSteps({
    pool: deps.pool,
    state,
    finish,
    closeQueue,
    connectedRedirect: (queue, params) =>
      noStoreRedirect(queue ? connectedUrl(queue, params) : `${CONNECTED_PAGE_PATH}?${params}`),
    redirect: noStoreRedirect,
    browserBound,
    ...deps.customMcp,
  });

  function connectedUrl(queue: Pick<ConnectQueue, "connectOrigin">, params: string): string {
    return `${queue.connectOrigin}${CONNECTED_PAGE_PATH}?${params}`;
  }

  /** Remove an account Composio created for a refused or orphaned step; failures only log. */
  async function discardAccount(client: ComposioClient, accountId: string, reason: string): Promise<void> {
    try {
      await removeComposioAccount(client, accountId);
    } catch (err) {
      log.warn("could not remove a Composio account from a refused connect step", {
        reason,
        code: err instanceof ComposioError ? err.code : "unknown",
      });
    }
  }

  /** Close the whole chain: its pending rows fail and the queue (and its cookie) stop working. */
  async function closeQueue(queueId: string, queue: ConnectQueue, code: string): Promise<void> {
    await store.markQueueFailed(queue.userId, queueId, code);
    await state.deleteQueue(queueId);
  }

  async function finish(queueId: string, queue: ConnectQueue, req: Request): Promise<Response> {
    await state.deleteQueue(queueId);
    const params = [
      `done=${queue.done.map(encodeURIComponent).join(",")}`,
      `failed=${queue.failed.map(encodeURIComponent).join(",")}`,
      `return_to=${encodeURIComponent(queue.returnTo)}`,
    ].join("&");
    return noStoreRedirect(connectedUrl(queue, params), {
      "Set-Cookie": clearConnectCookieHeader(isSecureCookieRequest(req)),
    });
  }

  async function failStep(queueId: string, queue: ConnectQueue, toolkit: string, code: string): Promise<void> {
    const connectionId = queue.connectionIds[toolkit];
    if (connectionId) await store.markFailed(queue.userId, connectionId, code);
    if (!queue.failed.includes(toolkit)) queue.failed.push(toolkit);
    await state.saveQueue(queueId, queue);
  }

  /**
   * A Composio link for `app`. When Composio says our stored auth config is
   * gone (deleted in its dashboard), that one id is replaced and the link
   * requested once more; any other failure goes to the caller.
   */
  async function createLink(client: ComposioClient, app: ConnectableApp, userId: string, callbackUrl: string) {
    const authConfigId = await ensureAuthConfig(deps.pool, client, app);
    try {
      return await client.createConnectLink({ authConfigId, userId, callbackUrl });
    } catch (err) {
      if (!(err instanceof ComposioError) || err.status !== 404) throw err;
      log.warn("stored Composio auth config is gone; replacing it", { toolkit: app.toolkit });
      const replaced = await ensureAuthConfig(deps.pool, client, app, authConfigId);
      return client.createConnectLink({ authConfigId: replaced, userId, callbackUrl });
    }
  }

  /**
   * Send the browser to the next app's freshly issued Composio link, skipping
   * (and reporting) any app whose link cannot be issued; with no app left, end
   * on the connected page.
   */
  async function advance(
    client: ComposioClient | null,
    queueId: string,
    queue: ConnectQueue,
    req: Request,
  ): Promise<Response> {
    // Serialize a queue's next step: a concurrent Continue waits for the first to
    // finish, then picks up the link it issued instead of minting another.
    const deadline = Date.now() + ADVANCE_WAIT_MS;
    let claim = await state.claimAdvance(queueId);
    while (!claim && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, ADVANCE_POLL_MS));
      claim = await state.claimAdvance(queueId);
    }
    if (!claim) return connectDeadEndPage("busy");
    try {
      const stored = await state.loadQueue(queueId);
      if (stored) queue.pendingStep = stored.pendingStep;
      const clientForQueue =
        queue.pendingStep?.kind === "custom_mcp" ? null : requireConfigured(client, APPS_CONNECT_GO_PATH);
      return await advanceClaimed(clientForQueue, queueId, queue, req);
    } finally {
      await state.releaseAdvance(queueId, claim);
    }
  }

  async function advanceClaimed(
    client: ComposioClient | null,
    queueId: string,
    queue: ConnectQueue,
    req: Request,
  ): Promise<Response> {
    if (queue.pendingStep?.kind === "custom_mcp") return customMcp.advance(queueId, queue, queue.pendingStep, req);
    const composio = requireConfigured(client, APPS_CONNECT_GO_PATH);
    for (let toolkit = nextToolkit(queue); toolkit; toolkit = nextToolkit(queue)) {
      const pending: PendingConnectStep | null = queue.pendingStep;
      if (pending) {
        if ("installationId" in pending) return finish(queueId, queue, req);
        // One outstanding link per queue: Continue pressed again (or replayed) goes back to it.
        if (pending.toolkit === toolkit && (await state.stepAlive(pending.state))) {
          return noStoreRedirect(pending.redirectUrl);
        }
        // Retire it. Only a step we consume here is ours to remove: one its callback
        // consumed is being finished there, and the callback clears `pendingStep` itself.
        if (await state.consumeStep(pending.state)) {
          await discardAccount(composio, pending.connectedAccountId, "step_replaced");
        }
        queue.pendingStep = null;
        await state.saveQueue(queueId, queue);
      }
      const app = await deps.findApp(toolkit);
      const connectionId = queue.connectionIds[toolkit];
      if (!app || app === "not_connectable" || !connectionId) {
        await failStep(queueId, queue, toolkit, "not_connectable");
        continue;
      }
      try {
        const stepState = newConnectToken();
        const callbackUrl = `${queue.connectOrigin}${API_PREFIX}${APPS_CONNECT_CALLBACK_PATH}?state=${stepState}`;
        const link = await createLink(composio, app, composioUserId(queue.userId), callbackUrl);
        await state.putStep(stepState, {
          queueId,
          userId: queue.userId,
          toolkit,
          connectionId,
          connectedAccountId: link.connectedAccountId,
        });
        queue.pendingStep = {
          state: stepState,
          toolkit,
          connectedAccountId: link.connectedAccountId,
          redirectUrl: link.redirectUrl,
        };
        if (!(await state.saveQueue(queueId, queue))) {
          // The queue expired while the link was issued: nothing can finish it.
          await state.consumeStep(stepState);
          await discardAccount(composio, link.connectedAccountId, "expired");
          return connectDeadEndPage("expired");
        }
        return noStoreRedirect(link.redirectUrl);
      } catch (err) {
        if (!(err instanceof ComposioError)) throw err;
        log.warn("could not issue a Composio connect link", { toolkit, status: err.status, code: err.code });
        await failStep(queueId, queue, toolkit, "link_unavailable");
      }
    }
    return finish(queueId, queue, req);
  }

  async function remainingAppNames(queue: ConnectQueue): Promise<string[]> {
    return Promise.all(
      queue.toolkits
        .filter((t) => !queue.done.includes(t))
        .map(async (t) => {
          if (queue.pendingStep?.kind === "custom_mcp" && queue.pendingStep.installationId === t) {
            return customMcpStepLabel(queue.pendingStep);
          }
          const app = await deps.findApp(t);
          return app && app !== "not_connectable" ? app.name : t;
        }),
    );
  }

  /** A custom app signs in at its own server, so the pages say so instead of naming a partner. */
  function signInCopy(queue: ConnectQueue) {
    return queue.pendingStep?.kind === "custom_mcp" ? customMcpSignInCopy(queue.pendingStep) : undefined;
  }

  async function codePage(queue: ConnectQueue, wrongCode: boolean): Promise<Response> {
    return connectCodePage({
      email: queue.email,
      appNames: await remainingAppNames(queue),
      formAction: `${API_PREFIX}${APPS_CONNECT_GO_PATH}`,
      wrongCode,
      signIn: signInCopy(queue),
    });
  }

  /** The queue this browser's cookie opens, or null. */
  async function cookieQueue(req: Request): Promise<{ queueId: string; queue: ConnectQueue } | null> {
    const cookie = readConnectCookie(req);
    const queue = cookie ? await state.loadQueue(cookie.queueId) : null;
    if (!cookie || !queue || !cookieOpensQueue(cookie, cookie.queueId, queue)) return null;
    return { queueId: cookie.queueId, queue };
  }

  return {
    async listConnections(_req: Request, ctx: AuthContext): Promise<Response> {
      requireConfigured(deps.client, APPS_CONNECTIONS_PATH);
      const [rows, unfinished] = await Promise.all([store.listVisible(ctx.userId), store.listUnfinished(ctx.userId)]);
      return jsonResponse({ connections: rows.map(toConnectionWire), unfinished });
    },

    async start(req: Request, ctx: AuthContext): Promise<Response> {
      requireConfigured(deps.client, APPS_CONNECT_START_PATH);
      const body = await readJsonBody(req);
      const { toolkits } = body;
      if (!Array.isArray(toolkits) || toolkits.length === 0) return startError("unknown_toolkit");
      if (toolkits.length > MAX_TOOLKITS_PER_START) return startError("too_many");
      if (!toolkits.every((t): t is string => typeof t === "string") || new Set(toolkits).size !== toolkits.length) {
        return startError("unknown_toolkit");
      }
      const apps: ConnectableApp[] = [];
      for (const toolkit of toolkits) {
        const app = await deps.findApp(toolkit);
        if (!app) return startError("unknown_toolkit");
        if (app === "not_connectable") return startError("not_connectable");
        if (app.connectKind === "api_key" && !app.apiKeyScheme) return startError("not_connectable");
        apps.push(app);
      }
      const returnTo = parseReturnTo(body.return_to);
      if (!returnTo) return startError("bad_return_to");

      const starts = await incrementFixedWindow(deps.redis, `apps:connect:starts:${ctx.userId}`, 60 * 60);
      if (starts > CONNECT_STARTS_PER_HOUR) return jsonResponse({ error: "rate_limited" }, 429);

      await upsertAppCatalogRows(deps.pool, apps);
      const queueId = randomUUID();
      const connectionIds = await store.createPending(ctx.userId, queueId, toolkits);
      // No-sign-in apps are the person's opt-in only: live at once, no Composio step.
      const done: string[] = [];
      for (const app of apps.filter((a) => a.connectKind === "none")) {
        const connectionId = connectionIds[app.toolkit];
        if (connectionId && (await store.activate(ctx.userId, connectionId, null, null))) done.push(app.toolkit);
      }
      const { connectOrigin, openExternally } = resolveConnectOrigins(req, deps.connectOrigin, deps.publicAppUrl);
      // A handed-off chain is proven by a code only the starter's app is shown.
      const confirm = openExternally ? issueConfirmCode() : null;
      await state.createQueue(queueId, {
        userId: ctx.userId,
        email: ctx.email,
        toolkits,
        connectionIds,
        done,
        failed: [],
        returnTo,
        connectOrigin,
        cookieHash: null,
        sessionBound: !openExternally,
        confirmCodeHash: confirm?.hash ?? null,
        confirmed: false,
        pendingStep: null,
      });
      const handoff = await state.createHandoff(queueId);
      return jsonResponse(
        {
          queue_id: queueId,
          first_url: `${connectOrigin}${API_PREFIX}${APPS_CONNECT_GO_PATH}?handoff=${handoff}`,
          open_externally: openExternally,
          confirm_code: confirm?.code ?? null,
        },
        201,
      );
    },

    /** Public: the handoff (first visit) or the queue cookie (Continue) authenticates. */
    async go(req: Request, ctx: AuthContext): Promise<Response> {
      const client = deps.client;
      const url = new URL(req.url);
      const secure = isSecureCookieRequest(req);

      if (url.searchParams.get("go") === "1") {
        const opened = await cookieQueue(req);
        if (!opened) return connectDeadEndPage("expired");
        const { queueId, queue } = opened;
        const refusal = sessionRefusal(queue, ctx);
        if (refusal) {
          await closeQueue(queueId, queue, refusal);
          return connectDeadEndPage(refusal, { "Set-Cookie": clearConnectCookieHeader(secure) });
        }
        if (!personProven(queue, ctx)) return codePage(queue, false);
        const visits = await incrementFixedWindow(deps.redis, `apps:connect:go:${queueId}`, 15 * 60);
        if (visits > CONNECT_GO_PER_QUEUE) return connectDeadEndPage("too_many");
        return advance(client, queueId, queue, req);
      }

      const queueId = await state.consumeHandoff(url.searchParams.get("handoff"));
      const queue = queueId ? await state.loadQueue(queueId) : null;
      if (!queueId || !queue) return connectDeadEndPage("expired");
      const refusal = sessionRefusal(queue, ctx);
      if (refusal) {
        log.warn("connect handoff opened in a browser without the starter's session", { reason: refusal });
        await closeQueue(queueId, queue, refusal);
        return connectDeadEndPage(refusal);
      }
      const cookie = issueConnectCookie(queueId);
      if (!(await state.saveQueue(queueId, { ...queue, cookieHash: cookie.hash }))) {
        return connectDeadEndPage("expired");
      }
      const response = personProven(queue, ctx)
        ? connectContinuePage({
            email: queue.email,
            appNames: await remainingAppNames(queue),
            continueHref: `${API_PREFIX}${APPS_CONNECT_GO_PATH}?go=1`,
            signIn: signInCopy(queue),
          })
        : await codePage(queue, false);
      response.headers.append("Set-Cookie", connectCookieHeader(cookie.value, secure));
      return response;
    },

    /**
     * Public: the system browser types the confirmation code of a handed-off
     * chain. Only a same-origin form post carries the queue cookie; a right
     * code starts the first sign-in, five wrong ones close the chain.
     */
    async confirm(req: Request, ctx: AuthContext): Promise<Response> {
      const client = deps.client;
      const secure = isSecureCookieRequest(req);
      if (crossSitePost(req)) return connectDeadEndPage("expired");
      let raw: string;
      try {
        raw = await readCappedBodyText(req, CONFIRM_BODY_MAX_BYTES);
      } catch (err) {
        if (err instanceof WorkerError && err.code === "PAYLOAD_TOO_LARGE") return connectDeadEndPage("expired");
        throw err;
      }
      const opened = await cookieQueue(req);
      if (!opened || opened.queue.sessionBound || !opened.queue.confirmCodeHash) return connectDeadEndPage("expired");
      const { queueId, queue } = opened;
      const refusal = sessionRefusal(queue, ctx);
      if (refusal) {
        await closeQueue(queueId, queue, refusal);
        return connectDeadEndPage(refusal, { "Set-Cookie": clearConnectCookieHeader(secure) });
      }
      if (!queue.confirmed) {
        const attempts = await incrementFixedWindow(deps.redis, `apps:connect:code:${queueId}`, 15 * 60);
        if (attempts > CONFIRM_CODE_ATTEMPTS) {
          await closeQueue(queueId, queue, "code_mismatch");
          return connectDeadEndPage("code_locked", { "Set-Cookie": clearConnectCookieHeader(secure) });
        }
        const code = (new URLSearchParams(raw).get("code") ?? "").trim();
        if (!confirmCodeMatches(code, queue.confirmCodeHash)) {
          if (attempts === CONFIRM_CODE_ATTEMPTS) {
            await closeQueue(queueId, queue, "code_mismatch");
            return connectDeadEndPage("code_locked", { "Set-Cookie": clearConnectCookieHeader(secure) });
          }
          return codePage(queue, true);
        }
        queue.confirmed = true;
        if (!(await state.saveQueue(queueId, queue))) return connectDeadEndPage("expired");
      }
      const visits = await incrementFixedWindow(deps.redis, `apps:connect:go:${queueId}`, 15 * 60);
      if (visits > CONNECT_GO_PER_QUEUE) return connectDeadEndPage("too_many");
      return advance(client, queueId, queue, req);
    },

    /** Public: Composio sends the browser here after each sign-in. */
    async callback(req: Request, ctx: AuthContext): Promise<Response> {
      const url = new URL(req.url);
      const step = await state.consumeStep(url.searchParams.get("state"));
      if (!step) return noStoreRedirect(`${CONNECTED_PAGE_PATH}?reason=expired`);
      if (step.kind === "custom_mcp") return customMcp.callback(step, req, ctx);
      const client = requireConfigured(deps.client, APPS_CONNECT_CALLBACK_PATH);
      const toolkitParam = encodeURIComponent(step.toolkit);
      const queue = await state.loadQueue(step.queueId);
      if (!queue || queue.userId !== step.userId) {
        await store.markFailed(step.userId, step.connectionId, "expired");
        await discardAccount(client, step.connectedAccountId, "expired");
        return noStoreRedirect(`${CONNECTED_PAGE_PATH}?failed=${toolkitParam}&reason=expired`);
      }
      // This step is answered; every path below saves or closes the queue.
      if (queue.pendingStep?.kind !== "custom_mcp" && queue.pendingStep?.connectedAccountId === step.connectedAccountId)
        queue.pendingStep = null;

      const refuse = async (code: string): Promise<Response> => {
        log.warn("refused an app connect callback", { code, toolkit: step.toolkit });
        await closeQueue(step.queueId, queue, code);
        await discardAccount(client, step.connectedAccountId, code);
        return noStoreRedirect(connectedUrl(queue, `failed=${toolkitParam}&reason=mismatch`));
      };

      if (!browserBound(queue, step.queueId, req, ctx)) return refuse("browser_mismatch");

      if (url.searchParams.get("status") !== "success") {
        await failStep(step.queueId, queue, step.toolkit, "cancelled");
        return advance(client, step.queueId, queue, req);
      }
      if (url.searchParams.get("connected_account_id") !== step.connectedAccountId) return refuse("account_mismatch");

      let account: Awaited<ReturnType<ComposioClient["getConnectedAccount"]>>;
      try {
        account = await client.getConnectedAccount(step.connectedAccountId);
      } catch (err) {
        if (!(err instanceof ComposioError)) throw err;
        log.warn("could not read a connected account after sign-in", { status: err.status, code: err.code });
        await failStep(step.queueId, queue, step.toolkit, "account_unreadable");
        return advance(client, step.queueId, queue, req);
      }
      if (
        account.id !== step.connectedAccountId ||
        account.userId !== composioUserId(queue.userId) ||
        account.toolkitSlug !== step.toolkit
      ) {
        return refuse("identity_mismatch");
      }
      if (account.status !== "ACTIVE") {
        await failStep(step.queueId, queue, step.toolkit, "not_active");
        return advance(client, step.queueId, queue, req);
      }

      const activated = await store.activate(queue.userId, step.connectionId, account.id, account.label);
      if (!activated) {
        await discardAccount(client, account.id, "superseded");
        await failStep(step.queueId, queue, step.toolkit, "superseded");
        return advance(client, step.queueId, queue, req);
      }
      for (const replaced of activated.replacedAccountIds) await discardAccount(client, replaced, "replaced");
      queue.done.push(step.toolkit);
      await state.saveQueue(step.queueId, queue);
      return advance(client, step.queueId, queue, req);
    },

    async patch(req: Request, ctx: AuthContext, connectionId: string): Promise<Response> {
      requireConfigured(deps.client, APPS_CONNECTIONS_PATH);
      const body = await readJsonBody(req);
      if (typeof body.enabled !== "boolean") throw new ValidationError("enabled must be a boolean");
      const row = await store.setEnabled(ctx.userId, connectionId, body.enabled);
      if (!row) throw new NotFoundError("app connection", connectionId);
      return jsonResponse(toConnectionWire(row));
    },

    async remove(_req: Request, ctx: AuthContext, connectionId: string): Promise<Response> {
      const client = requireConfigured(deps.client, APPS_CONNECTIONS_PATH);
      const row = await store.findVisible(ctx.userId, connectionId);
      if (!row) throw new NotFoundError("app connection", connectionId);
      if (row.external_account_id) {
        try {
          await removeComposioAccount(client, row.external_account_id);
        } catch (err) {
          if (!(err instanceof ComposioError)) throw err;
          // The message reaches the person: name the step, never the connection partner.
          throw new ExternalServiceError("apps", `disconnect failed with ${err.status || err.code}`);
        }
      }
      await store.markRevoked(ctx.userId, connectionId);
      return new Response(null, { status: 204 });
    },
  };
}

export type AppsConnectionsHandlers = ReturnType<typeof createAppsConnectionsHandlers>;
