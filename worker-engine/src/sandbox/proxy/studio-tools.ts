// worker-engine/src/sandbox/proxy/studio-tools.ts
//
// Host broker for the first-party MCP servers a sandboxed agent cannot run in
// its VM: schedule, somic_user (ask the user), skills, project_chats, trends
// (submit the project to Trends), apps, agents (run a sub-agent), and browser_tabs (the person's in-app
// browser on the project VM). Each needs the host database (and,
// for questions and chat notes, the live chat bus; for apps, the Composio key),
// so the host serves the very
// tool definitions the in-process Claude lane mounts — over MCP streamable HTTP,
// one stateless request at a time.
//
// Authority is server-derived only: on Vercel the stateless `studio.tools` sbx_
// token signs the session (run scope) and the user message (turn scope); on a
// DigitalOcean runtime the turn-bound `studio.tools` rt_ token row stores both.
// The path names the server. Nothing in the request body can choose a task,
// team, or project.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createAppsMcpServer } from "@/agent/capabilities/apps-tool.ts";
import { type BrowserTabsToolRuntime, createBrowserTabsMcpServer } from "@/agent/capabilities/browser-tabs-tool.ts";
import { createProjectChatsMcpServer } from "@/agent/capabilities/project-chats-tool.ts";
import { createAgentQuestionMcpServer } from "@/agent/capabilities/question-tool.ts";
import {
  createRunAgentMcpServer,
  RUN_AGENT_KEEPALIVE_MS,
  type RunAgentWaitNamer,
} from "@/agent/capabilities/run-agent-tool.ts";
import { createScheduleMcpServer } from "@/agent/capabilities/schedule-tool.ts";
import { createSkillMcpServer } from "@/agent/capabilities/skill-tool.ts";
import {
  STUDIO_TOOLS_PROXY_PREFIX,
  type StudioToolsMcpServer,
  studioToolsServerFromPath,
} from "@/agent/capabilities/studio-tools-broker-contract.ts";
import { createTrendsSubmitMcpServer, type TrendsSubmitToolRuntime } from "@/agent/capabilities/trends-submit-tool.ts";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import type { AgentQuestionRuntime } from "@/agent/questions.ts";
import type { RunAgentCaller } from "@/agent/run-agent/cross-worker.ts";
import type { AgentSession, AgentSessionStore } from "@/agent/session.ts";
import type { AppsRuntime } from "@/apps/apps-service.ts";
import type { PgPool } from "@/db/pool.ts";
import { loadProjectFileSyncScope } from "@/project-files/agent-project-file-sync.ts";
import type { ProjectChatsTurnQueue } from "@/projects/project-chats.ts";
import { RUNTIME_TOKEN_PREFIX, type RuntimeTokenStore } from "@/runtime/runtime-token-store.ts";
import { RUNTIME_TOKEN_AUDIENCE_STUDIO_TOOLS, runtimeServerName } from "@/runtime/runtime-wire.ts";
import type { RunningWorkspaceFileReader } from "@/sandbox/site-management-workspace-projector.ts";
import type { SchedulingStore } from "@/scheduling/scheduling-service.ts";
import { WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { redactUrlSecretsInText } from "@/shared/redact-url-secrets.ts";
import { recordBroker5xx } from "../metrics.ts";
import type { IdentifyBrokerRequest } from "./broker-request-log.ts";
import { type ProxyRateLimiter, proxyRateLimiter, proxyRateLimitKey } from "./rate-limit.ts";
import {
  createRunAgentWaitEventIds,
  parseRunAgentWaitEventId,
  runAgentWaitResumeRequest,
} from "./run-agent-wait-resume.ts";
import {
  isSandboxTokenRevokedStrict,
  SANDBOX_TOKEN_AUDIENCE_STUDIO_TOOLS,
  validateSandboxTokenWithScope,
} from "./tokens.ts";

const log = createLogger("studio-tools-proxy");
const BEARER_RE = /^Bearer\s+(.+)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface StudioToolsProxyDeps {
  pool: PgPool;
  /** Reports the verified caller and its parsed action to `observeBrokerRequest`. */
  identifyRequest?: IdentifyBrokerRequest;
  store: Pick<AgentSessionStore, "getById" | "getOrCreate">;
  queue?: ProjectChatsTurnQueue;
  /** Absent → the ask-user server answers 503 instead of mounting a dead tool. */
  questionRuntime?: AgentQuestionRuntime;
  /** Absent → the schedule server answers 503. */
  scheduling?: SchedulingStore;
  /** DB-backed `rt_` verification for DigitalOcean turns; absent → rt_ tokens are refused. */
  runtimeTokenStore?: Pick<RuntimeTokenStore, "verifyBoundTurn">;
  /** Live delivery of a project chat note to anyone viewing that chat. */
  chatEventBus?: Pick<ChatEventBus, "publish">;
  /** Tells open sidebars of a project to refetch its chats after an agent changes them. */
  notifyProjectChatsChanged?: (projectId: string) => Promise<void>;
  /** Absent → the Trends server answers 503. */
  trendsSubmit?: Omit<TrendsSubmitToolRuntime, "currentMessageId" | "readLiveWorkspaceFile">;
  /** Reads the turn's running machine, so the Trends dry run sees files written this turn. */
  readRunningWorkspaceFile?: RunningWorkspaceFileReader;
  /** Connected apps (Composio); absent when this server has no Composio key → the apps server answers 503. */
  apps?: AppsRuntime;
  /** Reaches the worker that owns the turn; absent → the agents server answers 503. */
  runAgent?: RunAgentCaller;
  /** Test seam for the long-call progress interval. */
  runAgentKeepaliveMs?: number;
  /** The in-app browser (`browserTabsBrokerDeps`); absent → the browser_tabs server answers 503. */
  browserTabs?: BrowserTabsToolRuntime;
  rateLimiter?: ProxyRateLimiter;
}

interface TokenScope {
  /** Rate-limit bucket: the sandbox name on Vercel, the runtime server on DigitalOcean. */
  holder: string;
  /** The machine the turn runs on: the Vercel sandbox name, or the runtime server's name. */
  sandboxName: string;
  /** Set on a DigitalOcean runtime server, whose files are read through its runner. */
  runtimeServerId: string | null;
  sessionId: string;
  turnScope: string;
}

/** The session and turn a presented token is bound to, or the refusal to send. */
async function resolveTokenScope(token: string, deps: StudioToolsProxyDeps): Promise<TokenScope | Response> {
  if (token.startsWith(RUNTIME_TOKEN_PREFIX)) {
    if (!deps.runtimeTokenStore?.verifyBoundTurn) {
      return brokerError("Invalid studio tools token", "STUDIO_TOOLS_INVALID_TOKEN", 401);
    }
    const verified = await deps.runtimeTokenStore.verifyBoundTurn({
      token,
      audience: RUNTIME_TOKEN_AUDIENCE_STUDIO_TOOLS,
    });
    if (!verified.ok || !verified.sessionId || !verified.turnId) {
      return brokerError("Invalid studio tools token", "STUDIO_TOOLS_INVALID_TOKEN", 401);
    }
    return {
      holder: `runtime:${verified.serverId}`,
      sandboxName: runtimeServerName(verified.serverId),
      runtimeServerId: verified.serverId,
      sessionId: verified.sessionId,
      turnScope: verified.turnId,
    };
  }
  const validated = validateSandboxTokenWithScope(token, SANDBOX_TOKEN_AUDIENCE_STUDIO_TOOLS);
  if (!validated) return brokerError("Invalid studio tools token", "STUDIO_TOOLS_INVALID_TOKEN", 401);
  // Fails closed like the sibling app-runtime and site-management brokers: an unreadable
  // denylist denies the request, but as a retryable 503 rather than the generic 500 the
  // handler's outer catch would emit.
  let revoked: boolean;
  try {
    revoked = await isSandboxTokenRevokedStrict(token);
  } catch {
    return brokerError("Studio tools token denylist is unavailable", "STUDIO_TOOLS_DENYLIST_UNAVAILABLE", 503);
  }
  if (revoked) {
    return brokerError("Studio tools token revoked", "STUDIO_TOOLS_TOKEN_REVOKED", 401);
  }
  return {
    holder: validated.sandboxName,
    sandboxName: validated.sandboxName,
    runtimeServerId: null,
    sessionId: validated.runScope,
    turnScope: validated.turnScope ?? "",
  };
}

function brokerError(message: string, code: string, statusCode: number): Response {
  const error = new WorkerError(message, code, statusCode);
  return new Response(JSON.stringify(error.toJSON()), {
    status: error.statusCode,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * The MCP server instance for one request. The SDK factories return the same
 * server object the host-SDK Claude lane runs in-process; here it is bound to
 * an HTTP transport instead. Questions use next-turn delivery: an HTTP request
 * (and the VM behind it) is never held open waiting for a person.
 */
async function buildServer(
  server: StudioToolsMcpServer,
  deps: StudioToolsProxyDeps,
  session: AgentSession,
  scope: TokenScope,
  signal: AbortSignal,
  nameWait: RunAgentWaitNamer | undefined,
): Promise<McpServer | Response> {
  const turnScope = scope.turnScope;
  switch (server) {
    case "schedule":
      if (!deps.scheduling) return brokerError("Scheduling is unavailable", "STUDIO_TOOLS_UNAVAILABLE", 503);
      // Schedules are managed as the author of the signed turn message.
      if (!UUID_RE.test(turnScope)) {
        return brokerError("Token is not scoped to a turn", "STUDIO_TOOLS_TURN_SCOPE_REQUIRED", 403);
      }
      return createScheduleMcpServer(
        { pool: deps.pool, service: deps.scheduling, currentMessageId: turnScope },
        session,
        signal,
      ).instance as McpServer;
    case "somic_user":
      if (!deps.questionRuntime) return brokerError("Questions are unavailable", "STUDIO_TOOLS_UNAVAILABLE", 503);
      return createAgentQuestionMcpServer(deps.questionRuntime, session, signal, "next_turn").instance as McpServer;
    case "skills":
      // A saved skill records the message that produced it; the turn scope is
      // that message, signed into the token by the host.
      if (!UUID_RE.test(turnScope)) {
        return brokerError("Token is not scoped to a turn", "STUDIO_TOOLS_TURN_SCOPE_REQUIRED", 403);
      }
      return createSkillMcpServer({ pool: deps.pool, currentMessageId: turnScope }, session, signal)
        .instance as McpServer;
    case "project_chats":
      // The person whose access the tools use is the author of the signed turn message.
      if (!UUID_RE.test(turnScope)) {
        return brokerError("Token is not scoped to a turn", "STUDIO_TOOLS_TURN_SCOPE_REQUIRED", 403);
      }
      return createProjectChatsMcpServer(
        {
          pool: deps.pool,
          store: deps.store,
          queue: deps.queue,
          bus: deps.chatEventBus,
          notifyChatsChanged: deps.notifyProjectChatsChanged,
          currentMessageId: turnScope,
        },
        session,
        signal,
      ).instance as McpServer;
    case "trends": {
      // The confirming answer is the signed turn message; its author is whose files go public.
      if (!deps.trendsSubmit) return brokerError("Trends submission is unavailable", "STUDIO_TOOLS_UNAVAILABLE", 503);
      if (!UUID_RE.test(turnScope)) {
        return brokerError("Token is not scoped to a turn", "STUDIO_TOOLS_TURN_SCOPE_REQUIRED", 403);
      }
      const readRunning = deps.readRunningWorkspaceFile;
      const fileScope = readRunning
        ? await loadProjectFileSyncScope(deps.pool, { sessionId: session.id, messageId: turnScope })
        : null;
      const projectId = fileScope?.projectId;
      return createTrendsSubmitMcpServer(
        {
          ...deps.trendsSubmit,
          currentMessageId: turnScope,
          ...(readRunning && fileScope && projectId
            ? {
                readLiveWorkspaceFile: (path: string) =>
                  readRunning({
                    pool: deps.pool,
                    sandboxName: scope.sandboxName,
                    runtimeServerId: scope.runtimeServerId,
                    scope: { ...fileScope, projectId },
                    path,
                  }),
              }
            : {}),
        },
        session,
        signal,
      ).instance as McpServer;
    }
    case "apps":
      // The person whose apps are used is the author of the signed turn
      // message; every call re-derives that and their access (apps-service).
      if (!deps.apps) return brokerError("Apps are unavailable", "STUDIO_TOOLS_UNAVAILABLE", 503);
      if (!UUID_RE.test(turnScope)) {
        return brokerError("Token is not scoped to a turn", "STUDIO_TOOLS_TURN_SCOPE_REQUIRED", 403);
      }
      return createAppsMcpServer(deps.apps, { currentMessageId: turnScope }, session).instance as McpServer;
    case "agents":
      // The sub-agent runs in the live turn the token signs, on whichever worker owns it.
      if (!deps.runAgent) return brokerError("Sub-agents are unavailable", "STUDIO_TOOLS_UNAVAILABLE", 503);
      if (!UUID_RE.test(turnScope)) {
        return brokerError("Token is not scoped to a turn", "STUDIO_TOOLS_TURN_SCOPE_REQUIRED", 403);
      }
      return createRunAgentMcpServer(deps.runAgent, { sessionId: session.id, turnMessageId: turnScope }, signal, {
        keepaliveMs: deps.runAgentKeepaliveMs ?? RUN_AGENT_KEEPALIVE_MS,
        nameWait,
      }).instance as McpServer;
    case "browser_tabs":
      // Whose browser is the author of the signed turn message, re-derived on every call.
      if (!deps.browserTabs) return brokerError("The browser is unavailable", "STUDIO_TOOLS_UNAVAILABLE", 503);
      if (!UUID_RE.test(turnScope)) {
        return brokerError("Token is not scoped to a turn", "STUDIO_TOOLS_TURN_SCOPE_REQUIRED", 403);
      }
      return createBrowserTabsMcpServer(deps.browserTabs, { currentMessageId: turnScope }, session)
        .instance as McpServer;
  }
}

export async function handleStudioToolsProxy(req: Request, deps: StudioToolsProxyDeps): Promise<Response> {
  let sandboxName = "unknown";
  try {
    const server = studioToolsServerFromPath(new URL(req.url).pathname);
    if (!server) return brokerError("Unknown studio tools server", "STUDIO_TOOLS_UNKNOWN_SERVER", 404);

    const token = BEARER_RE.exec(req.headers.get("Authorization") ?? "")?.[1] ?? null;
    if (!token) return brokerError("Missing studio tools token", "STUDIO_TOOLS_AUTH_REQUIRED", 401);
    const scope = await resolveTokenScope(token, deps);
    if (scope instanceof Response) return scope;
    sandboxName = scope.holder;
    const sessionId = scope.sessionId;
    if (!UUID_RE.test(sessionId)) {
      return brokerError("Token is not scoped to a session", "STUDIO_TOOLS_SESSION_SCOPE_REQUIRED", 403);
    }
    // The MCP body is read by the transport, not here, so the route (one per server) names what was called.
    deps.identifyRequest?.({ sessionId, turnId: scope.turnScope || undefined, sandbox: scope.sandboxName });

    const rate = await (deps.rateLimiter ?? proxyRateLimiter).check(proxyRateLimitKey(sandboxName, sessionId));
    if (!rate.allowed) {
      const error = new WorkerError("Studio tools rate limit exceeded", "STUDIO_TOOLS_RATE_LIMITED", 429);
      return new Response(JSON.stringify(error.toJSON()), {
        status: error.statusCode,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": String(Math.ceil(rate.retryAfterMs / 1000)),
        },
      });
    }

    const session = await deps.store.getById(sessionId);
    if (!session) return brokerError("Session not found", "STUDIO_TOOLS_SESSION_NOT_FOUND", 403);

    // Stateless: a fresh transport per request. Every server answers with one
    // JSON response, except `agents`: a sub-agent can run for many minutes, so
    // its call streams (SSE) and sends progress notes that keep the connection
    // alive; the server closes when that stream ends. A wait's events carry ids
    // that name it, and a client whose stream broke resumes with GET +
    // Last-Event-ID: that GET is the same wait again (run-agent-wait-resume.ts).
    const streams = server === "agents";
    const resumed = streams && req.method === "GET" ? parseRunAgentWaitEventId(req.headers.get("last-event-id")) : null;
    const waitEvents = streams ? createRunAgentWaitEventIds(resumed) : null;
    const mcp = await buildServer(server, deps, session, scope, req.signal, waitEvents?.nameWait);
    if (mcp instanceof Response) return mcp;
    const call = resumed ? runAgentWaitResumeRequest(req, resumed.wait) : req;
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: !streams,
      // Only calls get ids; the idle server-message GET stream stays as it was.
      ...(waitEvents && call.method === "POST" ? { eventStore: waitEvents.eventStore } : {}),
    });
    await mcp.connect(transport);
    let response: Response;
    try {
      response = await transport.handleRequest(call);
    } catch (error) {
      await mcp.close().catch(() => {});
      throw error;
    }
    if (!streams || !response.body) {
      await mcp.close().catch(() => {});
      return response;
    }
    const close = () => void mcp.close().catch(() => {});
    req.signal.addEventListener("abort", close, { once: true });
    return new Response(response.body.pipeThrough(new TransformStream({ flush: close })), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (error) {
    if (error instanceof WorkerError && error.statusCode < 500) {
      return brokerError(error.message, error.code, error.statusCode);
    }
    recordBroker5xx({ route: STUDIO_TOOLS_PROXY_PREFIX, sandbox: sandboxName, status: 500 });
    log.error("sandbox studio tools request failed", {
      sandbox: sandboxName,
      error_name: error instanceof Error ? error.name : typeof error,
      err: redactUrlSecretsInText(error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
    });
    return brokerError("Studio tools request failed", "STUDIO_TOOLS_FAILED", 500);
  }
}
