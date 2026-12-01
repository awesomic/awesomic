/**
 * App runtime MCP tool.
 *
 * Gives the chat agent the same dev-server lifecycle used by the App panel.
 * The handler delegates to the existing agent-dev-server route so start/stop,
 * config persistence, DigitalOcean runtime reconciliation, preview URL minting,
 * and error envelopes do not drift into a parallel implementation.
 */

import { APIError } from "@vercel/sandbox";
import type { AgentDevServerManager } from "@/agent/dev-server.ts";
import { defaultAgentDevServerManager } from "@/agent/dev-server.ts";
import type { AgentSession, AgentSessionStore } from "@/agent/session.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { type AgentDevServerRuntimeDeps, createAgentDevServerHandler } from "@/api/routes/agent-dev-server.ts";
import type { PgPool } from "@/db/pool.ts";
import type { RuntimeTokenCache } from "@/runtime/runtime-token-cache.ts";
import { APP_RUNTIME_TOOL_NAMES } from "./app-runtime-tool-names.ts";

export const APP_RUNTIME_MCP_SERVER = "app_runtime";

export const SOMIC_APP_RUNTIME_TOOL_NAMES: readonly string[] = Object.values(APP_RUNTIME_TOOL_NAMES).map(
  (name) => `mcp__${APP_RUNTIME_MCP_SERVER}__${name}`,
);

export const APP_RUNTIME_PROMPT = [
  "App runtime control:",
  "- To run, restart, stop, inspect, or change the user's app server, use the app_runtime tools.",
  "- Do not start dev servers with Bash for app previews; Bash servers are invisible to the App panel and preview lifecycle.",
  "- Report public_url as the public app link only when public_state is live, and say it is public while running. Use preview_url only for the in-Studio preview; never present a raw vercel.run URL as the public link.",
  "- For repository setup, inspect its manifests, environment examples, and startup instructions; detect required services such as PostgreSQL or Redis, provision missing dependencies using capabilities available in this runtime, and start them without waiting for the user to diagnose missing services. Honor declared service versions instead of adapting application logic to an older service. Preserve existing data and use isolated development resources.",
  "- For repository import/setup, read the available code-project handbook before acting (or follow its already-loaded instructions). If Docker or sudo is unavailable, try compatible user-owned native service binaries with verified integrity and app_runtime-managed services before reporting a missing capability; preserve the repository's database/runtime instead of substituting an embedded implementation.",
  "- Before migrations and app startup, verify dependencies through the application's configured connection: an authenticated SQL query for PostgreSQL and PING for Redis. A running process, open port, or pg_isready alone does not prove the application can use its database.",
  "- Allow the actual preview hostname in framework host validation without disabling that validation. Check the actual preview response; a successful localhost request does not prove the preview host is accepted. Configure assets, API routes, cookies, and login redirects for the actual URL returned by app_runtime; do not assume a path prefix or rewrite all URLs to relative paths. Relative API paths can resolve incorrectly on nested pages.",
  "- Before reporting the app ready, open its returned public_url when live (otherwise preview_url), check browser console/network failures, and exercise login when present, an application action, and reload of the resulting page. Fix failures and repeat that journey; HTTP 200 alone is not browser proof. If verification cannot run, report exactly what remains unverified.",
].join("\n");

export interface AppRuntimeToolRuntime {
  pool: PgPool;
  store: AgentSessionStore;
  manager?: AgentDevServerManager;
  runtimeDeps?: AgentDevServerRuntimeDeps & { runtimeTokenCache?: RuntimeTokenCache };
  origin?: string;
}

type ToolText = { content: { type: "text"; text: string }[]; isError?: boolean };

type AppRuntimeUnavailableReason = "control_plane_unreachable" | "runtime_not_ready";

interface AppRuntimeUnavailableOutcome {
  status: "unavailable";
  reason: AppRuntimeUnavailableReason;
  /** The route's own not-ready explanation; raw provider errors stay out. */
  detail?: string;
  guidance: string;
}

const APP_RUNTIME_STATIC_FALLBACK_GUIDANCE =
  "The app runtime is unavailable right now. Static preview and site publishing remain available; use those for a static site, or retry the app runtime after its control plane is reachable.";

function text(body: unknown, isError = false): ToolText {
  return {
    content: [{ type: "text", text: typeof body === "string" ? body : JSON.stringify(body, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function errText(error: unknown): ToolText {
  const outcome = appRuntimeUnavailableOutcome(error);
  return outcome ? text(outcome) : text({ error: error instanceof Error ? error.message : String(error) }, true);
}

export function createAppRuntimeHandlers(runtime: AppRuntimeToolRuntime, session: AgentSession) {
  async function callRoute(
    suffix: "" | "/start" | "/stop" | "/config",
    method: "GET" | "POST" | "PUT",
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const origin = normalizeOrigin(runtime.origin);
    const route = createAgentDevServerHandler(
      runtime.pool,
      runtime.store,
      runtime.manager ?? defaultAgentDevServerManager,
      runtime.runtimeDeps ?? {},
    );
    const req = new Request(`${origin}/agent/sessions/${encodeURIComponent(session.id)}/dev-server${suffix}`, {
      method,
      ...(body ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}),
    });
    const res = await route(req, await authContextForSession(runtime.pool, session));
    const payload = await readResponsePayload(res);
    if (!res.ok) {
      const outcome = appRuntimeUnavailableOutcome(payload);
      if (outcome) return outcome;
      throw new Error(errorMessage(payload, res.status));
    }
    return summarizeDevServerPayload(payload);
  }

  function guard<A>(fn: (args: A) => Promise<unknown>): (args: A) => Promise<ToolText> {
    return async (args) => {
      try {
        return text(await fn(args));
      } catch (err) {
        return errText(err);
      }
    };
  }

  return {
    status: guard(async () => callRoute("", "GET")),
    start: guard(async () => callRoute("/start", "POST")),
    stop: guard(async () => callRoute("/stop", "POST")),
    setCommand: guard(async (args: { dev_command: string }) =>
      callRoute("/config", "PUT", { dev_command: args.dev_command }),
    ),
    setPreviewPath: guard(async (args: { path: string }) => callRoute("/config", "PUT", { preview_path: args.path })),
  };
}

function appRuntimeUnavailableOutcome(error: unknown): AppRuntimeUnavailableOutcome | null {
  const record = error && typeof error === "object" ? (error as Record<string, unknown>) : null;
  const code = typeof record?.code === "string" ? record.code : null;
  if (code === "RUNTIME_NOT_READY") {
    const detail = typeof record?.error === "string" && record.error ? record.error : undefined;
    return {
      status: "unavailable",
      reason: "runtime_not_ready",
      ...(detail ? { detail } : {}),
      guidance: APP_RUNTIME_STATIC_FALLBACK_GUIDANCE,
    };
  }
  if (code === "RUNTIME_RUNNER_UNAVAILABLE" || code === "RUNTIME_APP_STOP_FAILED") {
    return {
      status: "unavailable",
      reason: "control_plane_unreachable",
      guidance: APP_RUNTIME_STATIC_FALLBACK_GUIDANCE,
    };
  }
  if (error instanceof APIError && isUnavailableAppRuntimeStatus(error.response?.status)) {
    return {
      status: "unavailable",
      reason: "control_plane_unreachable",
      guidance: APP_RUNTIME_STATIC_FALLBACK_GUIDANCE,
    };
  }
  return null;
}

function isUnavailableAppRuntimeStatus(status: unknown): boolean {
  return status === 404 || status === 408 || status === 504;
}

async function authContextForSession(pool: PgPool, session: AgentSession): Promise<AuthContext> {
  const result = await pool.query<{
    created_by: string | null;
    team_id: string | null;
  }>(`SELECT created_by, team_id FROM tasks WHERE id = $1`, [session.task_id]);
  const row = result.rows[0];
  const userId = row?.created_by ?? "";
  return {
    userId,
    email: "",
    name: "",
    avatarUrl: null,
    userRole: "user",
    sessionToken: "app-runtime-mcp",
    teamId: row?.team_id ?? null,
    teamName: null,
    teamRole: null,
  };
}

async function readResponsePayload(res: Response): Promise<unknown> {
  const textBody = await res.text();
  if (!textBody) return {};
  try {
    return JSON.parse(textBody);
  } catch {
    return { error: textBody };
  }
}

function errorMessage(payload: unknown, status: number): string {
  if (payload && typeof payload === "object") {
    const source = payload as Record<string, unknown>;
    const message = source.message ?? source.error;
    if (typeof message === "string" && message.trim()) return message;
  }
  return `app runtime request failed with HTTP ${status}`;
}

function summarizeDevServerPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const source = payload as Record<string, unknown>;
  const devServer = source.dev_server;
  if (!devServer || typeof devServer !== "object") return payload;
  const server = devServer as Record<string, unknown>;
  const config = server.config && typeof server.config === "object" ? (server.config as Record<string, unknown>) : {};
  const logs = Array.isArray(server.logs) ? server.logs.slice(-30) : [];
  return {
    state: server.state,
    preview_url: server.url,
    public_url: server.public_url,
    public_state: server.public_state,
    command: server.command,
    configured_command: config.dev_command,
    preview_path: config.preview_path,
    remote_kill_failed: source.remote_kill_failed === true,
    log_tail: logs,
  };
}

function normalizeOrigin(origin: string | undefined): string {
  const raw = origin?.trim() || "http://127.0.0.1";
  return raw.replace(/\/+$/, "");
}
