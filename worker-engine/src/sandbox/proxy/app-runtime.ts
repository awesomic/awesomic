// worker-engine/src/sandbox/proxy/app-runtime.ts
//
// Host RPC endpoint that runs the App-panel dev-server lifecycle (status / start
// / stop / config) on behalf of a persistent DigitalOcean runtime Droplet or the
// exact running Vercel task sandbox. Mirrors the templates-rag / project_files
// brokers: the thin client (tools/mcp-app-runtime-client.ts broker path) POSTs the op
// with its scoped `rt_` or `sbx_` token; the host resolves the session FROM THE
// TOKEN and runs the existing createAppRuntimeHandlers, so DB credentials and the
// dev-server lifecycle never enter a parallel implementation.
//
// SECURITY:
//   • `rt_` tokens are audience-pinned to a Droplet; stateless `sbx_` Vercel
//     tokens are additionally bound to the signed turn and exact task sandbox.
//     The host only attaches to that already-running sandbox and never creates a
//     second App Runtime owner.
//   • The session is HOST-TRUSTED: it comes from the audience-pinned token scope
//     (verified.sessionId), NEVER from the request body. A compromised Droplet can
//     only drive the op + clamped command/path for its OWN session.
import { createAppRuntimeHandlers } from "@/agent/capabilities/app-runtime-tool.ts";
import type { AgentDevServerManager } from "@/agent/dev-server.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import type { AgentDevServerRuntimeDeps } from "@/api/routes/agent-dev-server.ts";
import type { PgPool } from "@/db/pool.ts";
import type { RuntimeTokenCache } from "@/runtime/runtime-token-cache.ts";
import { RUNTIME_TOKEN_PREFIX } from "@/runtime/runtime-token-store.ts";
import {
  RUNTIME_RUNNER_TOKEN_TTL_MS,
  RUNTIME_TOKEN_AUDIENCE_APP_RUNTIME,
  RUNTIME_TOKEN_AUDIENCE_RUNNER_PROVISION,
  runtimeServerName,
} from "@/runtime/runtime-wire.ts";
import {
  type AppRuntimeProvisioningOperation,
  parseAppRuntimeProvisioningOperation,
  RunnerRpcClient,
} from "@/sandbox/digitalocean/runner-rpc.ts";
import { isSandboxVmNameOwnedBy, projectIdFromProjectVmName } from "@/sandbox/project-vm-name.ts";
import { createLogger } from "@/shared/logger.ts";
import { recordBroker5xx } from "../metrics.ts";
import { APP_RUNTIME_PROXY_PREFIX, runtimeProxySessionIdFromRequest, type VerifyRuntimeProxyToken } from "./handler.ts";
import { type ProxyRateLimiter, proxyRateLimiter, proxyRateLimitKey } from "./rate-limit.ts";
import { createProjectScopeResolver } from "./runtime-session-authority.ts";
import { isSandboxTokenRevokedStrict, validateSandboxTokenWithScope } from "./tokens.ts";

const log = createLogger("app-runtime-proxy");
const BEARER_RE = /^Bearer\s+(.+)$/i;

/** The dev-server ops a Droplet may drive. Crosses the broker boundary (client ↔
 *  host), so it is a named contract (§5 #12) pinned by the sibling test. */
export const APP_RUNTIME_PROXY_OPS = [
  "status",
  "start",
  "stop",
  "set_command",
  "set_preview_path",
  "provision",
] as const;
export type AppRuntimeProxyOp = (typeof APP_RUNTIME_PROXY_OPS)[number];

/** Static 500 body error. Crosses the broker boundary, so it is a named contract
 *  (§5 #12) — the in-Droplet client (tools/mcp-app-runtime-client.ts) surfaces it as-is
 *  and its test pins the literal. Never carries host-internal detail (§7). */
export const APP_RUNTIME_PROXY_FAILED_ERROR = "app_runtime_failed";
/** Static 403 body error for the confused-deputy project-scope guard (see below). */
export const APP_RUNTIME_PROXY_SCOPE_MISMATCH_ERROR = "project scope mismatch";

// Match the in-sandbox MCP tool's zod caps (tools/mcp-app-runtime-client.ts): a single
// dev command ≤500 chars, an absolute preview path ≤200 chars.
const MAX_DEV_COMMAND_LEN = 500;
const MAX_PREVIEW_PATH_LEN = 200;

type ToolText = { content: { type: "text"; text: string }[]; isError?: boolean };
type AppRuntimeHandlers = ReturnType<typeof createAppRuntimeHandlers>;

export interface AppRuntimeProxyDeps {
  pool: PgPool;
  store: AgentSessionStore;
  manager?: AgentDevServerManager;
  runtimeDeps: AgentDevServerRuntimeDeps & { runtimeTokenCache?: RuntimeTokenCache };
  origin?: string;
  /** Verifies `rt_` runtime tokens (DO servers). Absent → all tokens 401 (fail closed). */
  verifyRuntimeToken?: VerifyRuntimeProxyToken;
  rateLimiter?: ProxyRateLimiter;
  /**
   * Handlers factory; defaults to the real dev-server-backed createAppRuntimeHandlers.
   * Injectable ONLY so the broker's auth/parse/dispatch contract is unit-testable
   * without standing up the full dev-server route (which needs DB auth + backend
   * selection). Production wiring passes nothing → the real factory is used.
   */
  createHandlers?: (
    runtime: Parameters<typeof createAppRuntimeHandlers>[0],
    session: Parameters<typeof createAppRuntimeHandlers>[1],
  ) => AppRuntimeHandlers;
  /**
   * Confused-deputy guard (§7). Resolves the project the token's SESSION belongs
   * to (agent_session → task → project_id) and the project the token's SERVER is
   * actively attached to (runtime_server_project_attachments). BOTH inputs come
   * from the verified token scope — never the request body — so a token scoped to
   * one server/session cannot drive a dev server for a DIFFERENT project. When the
   * two projects differ (or either is unresolved) the broker returns 403. Injectable
   * only so the guard is unit-testable without a live DB; production defaults to a
   * pool-backed resolver.
   */
  resolveProjectScope?: (input: {
    sessionId: string;
    serverId: string;
  }) => Promise<{ sessionProjectId: string | null; serverProjectId: string | null }>;
  runProvisioning?: (input: {
    operation: AppRuntimeProvisioningOperation;
    serverId: string;
    teamId: string;
    projectId: string;
    sessionId: string;
  }) => Promise<{ exitCode: number }>;
  /** Resolves the signed turn from the host database; request body is never authority. */
  verifySandboxAppScope?: (input: { sessionId: string; turnId: string; sandboxName: string }) => Promise<boolean>;
}

export function createSandboxAppScopeVerifier(pool: PgPool) {
  return async (input: { sessionId: string; turnId: string; sandboxName: string }) => {
    const result = await pool.query<{
      task_id: string;
      project_id: string | null;
      sandbox_name: string | null;
      turn_id: string | null;
    }>(
      `SELECT s.task_id, t.project_id, t.sandbox_name, m.id AS turn_id
         FROM agent_sessions s
         JOIN tasks t ON t.id = s.task_id
         LEFT JOIN agent_messages m ON m.id = $2 AND m.session_id = s.id
        WHERE s.id = $1`,
      [input.sessionId, input.turnId],
    );
    const row = result.rows[0];
    if (!row || row.turn_id !== input.turnId) return false;
    if (!isSandboxVmNameOwnedBy(input.sandboxName, { taskId: row.task_id, projectId: row.project_id })) return false;
    // A chat VM must be the one recorded for this task; the project VM name is
    // never stored (it is shared) and is derived from `tasks.project_id` above.
    return row.sandbox_name === input.sandboxName || projectIdFromProjectVmName(input.sandboxName) !== null;
  };
}

/** The body fields a Droplet is allowed to influence — the op + clamped args. The
 *  session is NOT here; it is host-trusted from the token scope. */
export interface AppRuntimeProxyBody {
  op: AppRuntimeProxyOp;
  devCommand?: string;
  path?: string;
  operation?: AppRuntimeProvisioningOperation;
}

/** Parse + clamp the Droplet-supplied body at the trust boundary (§5 #14). */
export function parseAppRuntimeBody(raw: unknown): AppRuntimeProxyBody | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  if (typeof b.op !== "string" || !(APP_RUNTIME_PROXY_OPS as readonly string[]).includes(b.op)) return null;
  const op = b.op as AppRuntimeProxyOp;
  if (op === "provision") {
    if (Object.keys(b).sort().join(",") !== "op,operation") return null;
    try {
      return { op, operation: parseAppRuntimeProvisioningOperation(b.operation) };
    } catch {
      return null;
    }
  }
  const devCommand = typeof b.dev_command === "string" ? b.dev_command.slice(0, MAX_DEV_COMMAND_LEN) : undefined;
  const path = typeof b.path === "string" ? b.path.slice(0, MAX_PREVIEW_PATH_LEN) : undefined;
  return { op, devCommand, path };
}

function json(obj: unknown, status: number, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function dispatch(handlers: AppRuntimeHandlers, body: AppRuntimeProxyBody): Promise<ToolText> {
  switch (body.op) {
    case "status":
      return handlers.status({});
    case "start":
      return handlers.start({});
    case "stop":
      return handlers.stop({});
    case "set_command":
      return handlers.setCommand({ dev_command: body.devCommand ?? "" });
    case "set_preview_path":
      return handlers.setPreviewPath({ path: body.path ?? "" });
    case "provision":
      throw new Error("provisioning must use the authenticated runner broker");
  }
}

async function runProvisioningThroughRunner(
  deps: AppRuntimeProxyDeps,
  input: {
    operation: AppRuntimeProvisioningOperation;
    serverId: string;
    teamId: string;
    projectId: string;
    sessionId: string;
  },
): Promise<{ exitCode: number }> {
  const tokenStore = deps.runtimeDeps.runtimeTokenStore;
  if (!tokenStore || !deps.runtimeDeps.runtimeRunnerTransport) {
    throw new Error("runtime provisioning transport unavailable");
  }
  const server = await deps.pool.query<{ runner_url: string | null; team_id: string; project_id: string }>(
    `SELECT runner_url, team_id, project_id
       FROM runtime_servers
      WHERE id = $1 AND team_id = $2 AND project_id = $3 AND status = 'active'`,
    [input.serverId, input.teamId, input.projectId],
  );
  const row = server.rows[0];
  if (!row?.runner_url || row.team_id !== input.teamId || row.project_id !== input.projectId) {
    throw new Error("runtime provisioning authority unavailable");
  }
  const token = await tokenStore.issue({
    audience: RUNTIME_TOKEN_AUDIENCE_RUNNER_PROVISION,
    teamId: input.teamId,
    serverId: input.serverId,
    projectId: input.projectId,
    sessionId: input.sessionId,
    ttlMs: RUNTIME_RUNNER_TOKEN_TTL_MS,
  });
  try {
    return await new RunnerRpcClient({
      runnerUrl: row.runner_url,
      token: token.token,
      transport: deps.runtimeDeps.runtimeRunnerTransport,
    }).provisionAppRuntime(input.operation, {
      projectId: input.projectId,
      sessionId: input.sessionId,
    });
  } finally {
    // Successful runner verification already consumes the token atomically.
    // This is best-effort cleanup for transport failure before consumption; it
    // must never mask a successful side effect or the original RPC failure and
    // induce a retry of root provisioning.
    await tokenStore.revoke(token.id).catch((error) => {
      log.warn("runner provisioning token cleanup failed", {
        server_id: input.serverId,
        token_id: token.id,
        error: error instanceof Error ? error.name : "unknown",
      });
    });
  }
}

/** The handler ToolText encodes its result (and any isError) as a JSON string in
 *  the single text block; unwrap it so the client receives structured `result`. */
function parseToolText(result: ToolText): unknown {
  const raw = result.content?.[0]?.text ?? "";
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { text: raw };
  }
}

export async function handleAppRuntimeProxy(req: Request, deps: AppRuntimeProxyDeps): Promise<Response> {
  const token = BEARER_RE.exec(req.headers.get("Authorization") ?? "")?.[1] ?? null;
  if (!token) return json({ error: "missing token" }, 401);
  const expectedSessionId = runtimeProxySessionIdFromRequest(req);
  if (!expectedSessionId) return json({ error: "invalid token" }, 401);
  let sandboxName: string;
  let sessionId: string;
  let verified: { serverId: string; teamId: string } | null = null;
  if (token.startsWith(RUNTIME_TOKEN_PREFIX)) {
    if (!deps.verifyRuntimeToken) return json({ error: "invalid token" }, 401);
    const runtimeVerified = await deps.verifyRuntimeToken({
      token,
      audience: RUNTIME_TOKEN_AUDIENCE_APP_RUNTIME,
      sessionId: expectedSessionId,
    });
    if (!runtimeVerified.ok) return json({ error: "invalid token" }, 401);
    sandboxName = runtimeServerName(runtimeVerified.serverId);
    sessionId = runtimeVerified.sessionId ?? "";
    verified = runtimeVerified;
  } else {
    const sandboxVerified = validateSandboxTokenWithScope(token, RUNTIME_TOKEN_AUDIENCE_APP_RUNTIME);
    if (!sandboxVerified || !sandboxVerified.runScope || !sandboxVerified.turnScope) {
      return json({ error: "invalid token" }, 401);
    }
    try {
      if (await isSandboxTokenRevokedStrict(token)) return json({ error: "invalid token" }, 401);
    } catch {
      return json({ error: "sandbox token denylist unavailable" }, 503);
    }
    if (sandboxVerified.runScope !== expectedSessionId) return json({ error: "invalid token" }, 401);
    const scopeOk = await (deps.verifySandboxAppScope ?? createSandboxAppScopeVerifier(deps.pool))({
      sessionId: sandboxVerified.runScope,
      turnId: sandboxVerified.turnScope,
      sandboxName: sandboxVerified.sandboxName,
    });
    if (!scopeOk) return json({ error: "token scope mismatch" }, 403);
    sandboxName = sandboxVerified.sandboxName;
    sessionId = sandboxVerified.runScope;
  }
  // The token must be scoped to a run/session; the session is read ONLY from here.
  if (!sessionId) return json({ error: "token not scoped to a run" }, 403);

  const decision = await (deps.rateLimiter ?? proxyRateLimiter).check(proxyRateLimitKey(sandboxName, sessionId));
  if (!decision.allowed) {
    return json({ error: "rate limit exceeded" }, 429, {
      "Retry-After": String(Math.ceil(decision.retryAfterMs / 1000)),
    });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  const parsed = parseAppRuntimeBody(body);
  if (!parsed) return json({ error: "invalid request" }, 400);

  try {
    const session = await deps.store.getById(sessionId);
    if (!session) return json({ error: "session not found" }, 404);
    // Confused-deputy guard (§7): the token yields serverId + sessionId, but the
    // dev-server lifecycle acts on the SESSION's project. Reject unless the token's
    // server is the one actively attached to that same project, so a token scoped
    // to one server/session cannot drive another project's dev server.
    const resolveScope = deps.resolveProjectScope ?? createProjectScopeResolver(deps.pool);
    const scope = verified ? await resolveScope({ sessionId, serverId: verified.serverId }) : null;
    if (
      scope &&
      (!scope.sessionProjectId || !scope.serverProjectId || scope.sessionProjectId !== scope.serverProjectId)
    ) {
      log.warn("app runtime proxy project scope mismatch", {
        sandbox: sandboxName,
        session_project_matches_server: scope.sessionProjectId === scope.serverProjectId,
      });
      return json({ error: APP_RUNTIME_PROXY_SCOPE_MISMATCH_ERROR }, 403);
    }
    if (parsed.op === "provision") {
      const operation = parsed.operation;
      if (!operation) return json({ error: "invalid request" }, 400);
      if (!verified) {
        return json(
          { error: "Runtime provisioning is available only on DigitalOcean; this Vercel runtime does not support it." },
          403,
        );
      }
      if (!scope) return json({ error: "invalid token" }, 401);
      const projectId = scope.sessionProjectId;
      if (!projectId) return json({ error: APP_RUNTIME_PROXY_SCOPE_MISMATCH_ERROR }, 403);
      const provision = deps.runProvisioning ?? ((input) => runProvisioningThroughRunner(deps, input));
      const result = await provision({
        operation,
        serverId: verified.serverId,
        teamId: verified.teamId,
        projectId,
        sessionId,
      });
      if (result.exitCode !== 0) throw new Error("runtime provisioning failed");
      return json({ result: { state: "completed", exit_code: result.exitCode } }, 200);
    }
    const factory = deps.createHandlers ?? createAppRuntimeHandlers;
    const handlers = factory(
      {
        pool: deps.pool,
        store: deps.store,
        manager: deps.manager,
        runtimeDeps: deps.runtimeDeps,
        origin: deps.origin,
      },
      session,
    );
    const result = await dispatch(handlers, parsed);
    // The handler already encodes its own isError inside the text payload, so a
    // reached-and-ran op is always a transport 200 (mirrors templates-rag).
    return json({ result: parseToolText(result) }, 200);
  } catch (err) {
    // The real error is logged + metered HOST-SIDE only. The 500 body a Droplet
    // caller receives is a STATIC string — never echo err.message, which can leak
    // internal host detail (DB errors, file paths, upstream URLs) into the
    // user-controlled server (§7 info-leak hardening).
    log.warn("app runtime proxy failed", { sandbox: sandboxName, error: String(err) });
    recordBroker5xx({ route: APP_RUNTIME_PROXY_PREFIX, sandbox: sandboxName, status: 500 });
    return json({ error: APP_RUNTIME_PROXY_FAILED_ERROR }, 500);
  }
}
