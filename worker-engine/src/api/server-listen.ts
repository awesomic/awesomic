/**
 * The edge of the API server: `Bun.serve` itself, the browser stream's
 * WebSocket upgrade, and the host brokers (LLM, Cursor, tool and runtime
 * proxies) in-sandbox agents call. `api/server.ts` builds the routes and hands
 * the rest of each request to `listenApiServer` as `handle`.
 */

import type { Server } from "bun";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { routeSandboxToolBroker, type SandboxToolBrokerRouteDeps } from "@/api/sandbox-tool-broker-routes.ts";
import { handleAppRuntimeProxy } from "@/sandbox/proxy/app-runtime.ts";
import { handleBrowseProxy } from "@/sandbox/proxy/browse.ts";
import { handleCursorProxy } from "@/sandbox/proxy/cursor.ts";
import {
  ANTHROPIC_PROXY_PREFIX,
  APP_RUNTIME_PROXY_PREFIX,
  BROWSE_PROXY_PREFIX,
  CURSOR_PROXY_PREFIX,
  handleAnthropicProxy,
  handleOpenAIProxy,
  handleOpenRouterLlmProxy,
  handleOpenRouterProxy,
  OPENAI_PROXY_PREFIX,
  OPENROUTER_LLM_PROXY_PREFIX,
  OPENROUTER_PROXY_PREFIX,
} from "@/sandbox/proxy/handler.ts";
import { agentActivitySideEvent } from "@/shared/agent-activity-wire.ts";
import { serverProviderKey } from "@/shared/server-provider-keys.ts";
import { AGENT_MESSAGE_DELTA_EVENT } from "@/shared/types/events.ts";
import { malformedRequestUrlResponse, parseRequestUrl } from "./malformed-request-url.ts";
import type { BrowserStreamRelay, BrowserStreamSocketData } from "./routes/browser-stream-ws.ts";
import { singleMimeEssence } from "./routes/files-helpers.ts";

type OpenRouterLlmDeps = Parameters<typeof handleOpenRouterLlmProxy>[1];
type OpenRouterDeps = Parameters<typeof handleOpenRouterProxy>[1];

export interface HostBrokerProxyDeps {
  sandboxBrokerEnabled: boolean;
  rateLimiter: OpenRouterLlmDeps["rateLimiter"];
  verifyRuntimeToken: OpenRouterLlmDeps["verifyRuntimeToken"];
  recordLlmUsage: OpenRouterLlmDeps["recordLlmUsage"];
  recordSandboxLlmUsage: OpenRouterLlmDeps["recordSandboxLlmUsage"];
  admitSandboxLlmRequest: OpenRouterLlmDeps["admitSandboxLlmRequest"];
  openRouterMedia: Pick<
    OpenRouterDeps,
    | "resolveOpenRouterMediaPolicy"
    | "admitOpenRouterImageRequest"
    | "observeBrokeredMediaSpend"
    | "mediaRequestReplay"
    | "openRouterImageModelIds"
    | "openRouterVideoModelIds"
  >;
  resolveOpenAiUpstream: Parameters<typeof handleOpenAIProxy>[1]["resolveOpenAiUpstream"];
  anthropicMaxRequestBytes: number;
  chatEventBus: Pick<ChatEventBus, "publishSide"> | undefined;
  cursorProxyDeps: Parameters<typeof handleCursorProxy>[1];
  sandboxToolBrokerDeps: SandboxToolBrokerRouteDeps;
  /** Present only when the agent-session store is wired (the dev-server route's gate). */
  appRuntime: Omit<Parameters<typeof handleAppRuntimeProxy>[1], "origin"> | null;
  browseRuntime: Pick<Parameters<typeof handleBrowseProxy>[1], "runtimeTokenStore" | "resolveRuntimeBrowseAuthority">;
}

/** The broker response for `pathname`, or null when no host broker owns it. */
export function routeHostBrokerProxies(
  req: Request,
  pathname: string,
  deps: HostBrokerProxyDeps,
): Promise<Response> | Response | null {
  const llm = {
    upstreamFetch: fetch,
    rateLimiter: deps.rateLimiter,
    verifyRuntimeToken: deps.verifyRuntimeToken,
    recordLlmUsage: deps.recordLlmUsage,
    admitSandboxLlmRequest: deps.admitSandboxLlmRequest,
  };
  // OpenRouter brokers also serve the non-isolated host OpenCode fallback
  // over worker loopback. Both routes require audience-scoped tokens, so
  // they remain closed when the Vercel sandbox kill switch is off.
  if (pathname.startsWith(OPENROUTER_LLM_PROXY_PREFIX)) {
    return handleOpenRouterLlmProxy(req, {
      ...llm,
      getApiKey: () => serverProviderKey("openrouter") ?? "",
      recordSandboxLlmUsage: deps.recordSandboxLlmUsage,
    });
  }
  if (pathname.startsWith(OPENROUTER_PROXY_PREFIX)) {
    return handleOpenRouterProxy(req, {
      ...llm,
      getApiKey: () => serverProviderKey("openrouter") ?? "",
      ...deps.openRouterMedia,
    });
  }

  // Broker endpoints accept scoped runtime credentials only.
  if (!deps.sandboxBrokerEnabled) return null;
  if (pathname.startsWith(OPENAI_PROXY_PREFIX)) {
    return handleOpenAIProxy(req, {
      ...llm,
      getApiKey: () => serverProviderKey("openai") ?? "",
      resolveOpenAiUpstream: deps.resolveOpenAiUpstream,
      recordSandboxLlmUsage: deps.recordSandboxLlmUsage,
    });
  }

  // Sandbox proxy: in-sandbox Claude reaches Anthropic through the host. The
  // per-sandbox token arrives as x-api-key and is swapped for the real key,
  // which never enters the sandbox.
  if (pathname.startsWith(ANTHROPIC_PROXY_PREFIX)) {
    const bus = deps.chatEventBus;
    return handleAnthropicProxy(req, {
      ...llm,
      getApiKey: () => serverProviderKey("anthropic") ?? "",
      recordSandboxLlmUsage: deps.recordSandboxLlmUsage,
      ...(deps.anthropicMaxRequestBytes > 0 ? { anthropicMaxRequestBytes: deps.anthropicMaxRequestBytes } : {}),
      onAnthropicMessageDelta: bus
        ? (delta) => {
            bus.publishSide(delta.sessionId, {
              type: AGENT_MESSAGE_DELTA_EVENT,
              payload: {
                type: AGENT_MESSAGE_DELTA_EVENT,
                sessionId: delta.sessionId,
                messageId: delta.messageId,
                textDelta: delta.textDelta,
              },
            });
          }
        : undefined,
      onAnthropicActivity: bus
        ? (observed) =>
            bus.publishSide(
              observed.sessionId,
              agentActivitySideEvent({ sessionId: observed.sessionId, turnId: observed.turnId }, observed.activity),
            )
        : undefined,
    });
  }

  // Sandbox proxy: in-sandbox cursor-agent reaches Cursor through the host.
  // Stateful two-step: the per-sandbox/rt_ token is swapped for the real
  // CURSOR_API_KEY only on /auth/exchange_user_api_key; the issued JWT is
  // tracked so every later Connect-RPC (incl. the chat stream) stays
  // rate-limited. Real key never enters the VM.
  if (pathname.startsWith(CURSOR_PROXY_PREFIX)) return handleCursorProxy(req, deps.cursorProxyDeps);

  // Tool brokers (templates, project files, Studio tools, site, video,
  // memory, transfer): each takes session and turn from its own token.
  const brokered = routeSandboxToolBroker(req, pathname, deps.sandboxToolBrokerDeps);
  if (brokered) return brokered;

  // Sandbox RPC: an in-Droplet agent drives the App-panel dev-server
  // lifecycle on the host (session resolved from the audience-pinned rt_
  // token, never the body). Only mounted when the agent-session store is
  // wired (same gate as the dev-server route it delegates to). Stateless
  // sbx_ Vercel tokens are rejected inside the broker (no persistent runtime).
  if (deps.appRuntime && pathname.startsWith(APP_RUNTIME_PROXY_PREFIX)) {
    return handleAppRuntimeProxy(req, {
      ...deps.appRuntime,
      origin: process.env.APP_RUNTIME_ORIGIN ?? process.env.SANDBOX_PROXY_PUBLIC_BASE_URL,
    });
  }

  // Sandbox RPC: in-sandbox browser MCP browses a URL on the host (the microVM
  // has deny-by-default egress). The host resolves+validates the host, loads it
  // in a per-call chromium whose egress proxy refuses internal addresses and
  // dials only validated IPs (no DNS-rebind / sub-resource SSRF), and ships the
  // artifacts back. Token-gated + rate-limited (deps defaulted).
  if (pathname.startsWith(BROWSE_PROXY_PREFIX)) {
    return handleBrowseProxy(req, { rateLimiter: deps.rateLimiter, ...deps.browseRuntime });
  }
  return null;
}

export type ApiServer = Server<BrowserStreamSocketData>;

/**
 * Bun's `idleTimeout` is not an idle timer for an answer in progress: Bun closes
 * a response still open that many seconds after its request was read, however
 * many bytes it sent meanwhile (`__tests__/server-listen-idle.test.ts`). An event
 * stream is held open on purpose and sends its own keepalives — a `run_agent`
 * wait, a model's reply through the LLM proxy, a chat's live events — so its
 * request is taken off that clock; the stream ending or the peer leaving ends
 * it. Every other request keeps the clock, which is per request: the next
 * request on the same connection starts it again. An in-process
 * `server.fetch(request)` has no connection, and Bun passes it no server.
 */
export function keepEventStreamOpen(
  server: Pick<Server<unknown>, "timeout"> | undefined,
  req: Request,
  response: Response,
): Response {
  if (singleMimeEssence(response.headers.get("content-type")) === "text/event-stream") server?.timeout(req, 0);
  return response;
}

/**
 * Start listening. A browser stream upgrade is the first thing checked after
 * the request target parses; every other request goes to `handle`.
 */
export function listenApiServer(input: {
  port: number;
  maxRequestBodySize: number;
  browserStream: BrowserStreamRelay | null;
  handle: (req: Request, url: URL) => Promise<Response>;
}): ApiServer {
  const stream = input.browserStream;
  return Bun.serve<BrowserStreamSocketData>({
    port: input.port,
    idleTimeout: 255, // Max value: the longest any non-stream request may take to answer (see keepEventStreamOpen)
    maxRequestBodySize: input.maxRequestBodySize,
    websocket: stream?.websocketHandler ?? { message() {} },
    async fetch(req, server): Promise<Response | undefined> {
      // Parse the request target once, before anything else in the handler. Bun
      // hands an authority-form target (a scanner's `CONNECT 1.1.1.1:80`) through
      // as a bare authority, which `new URL` rejects — and the old first statement
      // parsed it inline on the preflight path, so the TypeError escaped `fetch`
      // as an unhandled rejection and a 5xx. A target we cannot resolve gets a
      // quiet 400 here and is never considered as a route or proxy target.
      const url = parseRequestUrl(req.url);
      if (!url) return malformedRequestUrlResponse();
      if (stream?.shouldUpgrade(req, url)) return stream.upgrade(server, req, url);
      return keepEventStreamOpen(server, req, await input.handle(req, url));
    },
  });
}
