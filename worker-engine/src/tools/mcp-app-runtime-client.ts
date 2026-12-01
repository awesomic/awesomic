/**
 * MCP App Runtime server — the standalone bundle entrypoint.
 *
 * Exposes the App panel dev-server lifecycle to workspace agents: status,
 * start, stop, command edits, preview path edits, and runtime provisioning.
 *
 * This is the file bundled into `/opt/somic-mcp/mcp-app-runtime.js` for runtimes
 * that do not have the Studio database: a DigitalOcean runtime reaches the host
 * through the authenticated /proxy/app-runtime broker, and a Vercel Sandbox
 * loads the explicit unsupported shim. It must stay free of the worker's
 * database, Sentry, and Vercel SDK graph: the runtime runner route ships it
 * under a per-bundle byte bound (runtime/mcp-bundle-set.ts), and pulling the
 * host's in-process lifecycle in here once pushed it over that bound, so new
 * DigitalOcean runtimes booted without the tool. The Studio host's in-process
 * lifecycle lives in mcp-app-runtime.ts, which reuses this tool surface.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import { APP_RUNTIME_TOOL_NAMES } from "@/agent/capabilities/app-runtime-tool-names.ts";
import { createStudioMcpServer } from "@/agent/capabilities/tool-argument-guide.ts";
import { runtimeProxySessionHeaders } from "@/runtime/runtime-wire.ts";
import { isBrokerResponseFailure, parseBrokerResponseBody } from "./broker-response.ts";

/** Broker request timeout for quick ops — matches sibling broker clients (mcp-templates-rag-client.ts). */
const REQUEST_TIMEOUT_MS = 30_000;

type AppRuntimeToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

type AppRuntimeProvisioningArgs =
  | { kind: "install"; packages: string[] }
  | { kind: "service"; name: string; action: "start" | "stop" | "restart" | "reload" | "status" | "enable" | "disable" }
  | { kind: "db_mysql"; database: string; user: string }
  | { kind: "db_admin"; engine: "mysql" | "postgres" };

/** One implementation of every app_runtime tool: broker client, unsupported shim, or host in-process. */
export interface AppRuntimeToolHandlers {
  status(args: Record<string, never>): Promise<AppRuntimeToolResult>;
  start(args: Record<string, never>): Promise<AppRuntimeToolResult>;
  stop(args: Record<string, never>): Promise<AppRuntimeToolResult>;
  setCommand(args: { dev_command: string }): Promise<AppRuntimeToolResult>;
  setPreviewPath(args: { path: string }): Promise<AppRuntimeToolResult>;
  provision(operation: AppRuntimeProvisioningArgs): Promise<AppRuntimeToolResult>;
}

/**
 * Start/Stop defer to the producer-owned dev-server lifecycle. They do not get
 * an independently guessed broker deadline: the host's phase/start settlement
 * returns the true running status or its exact failure. Quick operations keep
 * the ordinary bounded RPC timeout.
 */
export function appRuntimeBrokerTimeoutMs(op: unknown): number | null {
  return op === "start" || op === "stop" ? null : REQUEST_TIMEOUT_MS;
}

/**
 * The broker always answers JSON, so a non-JSON error body came from a proxy in
 * front of it — e.g. Cloudflare's 524 page when a Start outlives the edge
 * timeout. That says nothing about the operation: the host may still be running
 * it, so point the agent at status instead of a blind retry.
 */
function unansweredBrokerError(op: unknown, status: number): string {
  const unanswered = `Studio did not answer the app runtime ${String(op)} request (HTTP ${status}, not a Studio response).`;
  if (op !== "start" && op !== "stop") return unanswered;
  return `${unanswered} The ${op} may still be running; call ${APP_RUNTIME_TOOL_NAMES.status} to read the real state before retrying.`;
}

export function appRuntimeToolText(body: unknown, isError = false): AppRuntimeToolResult {
  return {
    content: [{ type: "text", text: typeof body === "string" ? body : JSON.stringify(body, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * Thin client for the host /proxy/app-runtime broker (persistent DO Droplet path):
 * each tool POSTs its op to the host, which resolves the session from the `rt_`
 * token and runs the real dev-server lifecycle. The op strings mirror
 * APP_RUNTIME_PROXY_OPS in sandbox/proxy/app-runtime.ts (the broker parses them);
 * kept as literals here so this snapshot-baked bundle stays dependency-light.
 * Exported for unit testing with a stub fetch.
 */
export function brokerClientHandlers(url: string, token: string, fetchImpl: typeof fetch = fetch, sessionId?: string) {
  async function call(payload: Record<string, unknown>): Promise<AppRuntimeToolResult> {
    let res: Response;
    let raw: string;
    try {
      const timeoutMs = appRuntimeBrokerTimeoutMs(payload.op);
      res = await fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          ...runtimeProxySessionHeaders(sessionId),
        },
        body: JSON.stringify(payload),
        // Quick broker operations stay bounded so a wedged host surfaces as an
        // error ToolResult. Start/Stop instead wait for the producer-owned
        // lifecycle settlement; an independently guessed deadline can only
        // manufacture a failure while that same operation keeps running.
        ...(timeoutMs === null ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
      });
      raw = await res.text();
    } catch (error) {
      return appRuntimeToolText(
        { error: error instanceof Error ? error.message : String(error), state: "error" },
        true,
      );
    }
    // An empty error body is no Studio answer either.
    if (!res.ok && !raw) {
      return appRuntimeToolText({ error: unansweredBrokerError(payload.op, res.status), state: "error" }, true);
    }
    // Studio always answers JSON, so an empty success body is no answer either.
    const parsed: unknown = parseBrokerResponseBody(res, raw);
    if (isBrokerResponseFailure(parsed)) {
      // A non-JSON error body came from something in front of the host, so the
      // operation's outcome is unknown; a non-JSON success body is no answer at
      // all, and the shared boundary names it instead of pasting it.
      if (!res.ok) {
        return appRuntimeToolText({ error: unansweredBrokerError(payload.op, res.status), state: "error" }, true);
      }
      return appRuntimeToolText({ error: parsed.message, state: "error" }, true);
    }
    if (!res.ok) {
      const error =
        parsed && typeof parsed === "object" && "error" in parsed
          ? (parsed as { error: unknown }).error
          : `app runtime broker returned HTTP ${res.status}`;
      return appRuntimeToolText({ error, state: "error" }, true);
    }
    const result =
      parsed && typeof parsed === "object" && "result" in parsed ? (parsed as { result: unknown }).result : parsed;
    return appRuntimeToolText(result);
  }
  return {
    status: async () => call({ op: "status" }),
    start: async () => call({ op: "start" }),
    stop: async () => call({ op: "stop" }),
    setCommand: async (args: { dev_command: string }) => call({ op: "set_command", dev_command: args.dev_command }),
    setPreviewPath: async (args: { path: string }) => call({ op: "set_preview_path", path: args.path }),
    provision: async (operation: AppRuntimeProvisioningArgs) => call({ op: "provision", operation }),
  } satisfies AppRuntimeToolHandlers;
}

function unsupportedHandlers(reason: string): AppRuntimeToolHandlers {
  const reply = async () =>
    appRuntimeToolText(
      {
        error: reason,
        state: "unsupported",
        preview_url: null,
        note: "Do not start a dev server with Bash for the App preview; it will not be connected to the user's App panel.",
      },
      true,
    );
  return {
    status: reply,
    start: reply,
    stop: reply,
    setCommand: reply,
    setPreviewPath: reply,
    provision: reply,
  };
}

/**
 * Handlers for a runtime that reaches app_runtime without the Studio database:
 * (a) a scoped host-broker token (DigitalOcean runtime, or a Vercel Sandbox turn
 * that has one) → broker client, the host runs the real lifecycle; (b) no token →
 * the unsupported shim. Null when neither is configured — only the Studio host
 * has an in-process fallback.
 */
export function remoteAppRuntimeHandlers(): AppRuntimeToolHandlers | null {
  const env = process.env;
  const brokerUrl = env.APP_RUNTIME_BROKER_URL?.trim();
  const brokerToken = env.APP_RUNTIME_BROKER_TOKEN?.trim();
  if (brokerUrl && brokerToken) return brokerClientHandlers(brokerUrl, brokerToken, fetch, env.SOMIC_SESSION_ID);
  const unsupportedReason = env.APP_RUNTIME_UNSUPPORTED_REASON?.trim();
  if (unsupportedReason) return unsupportedHandlers(unsupportedReason);
  return null;
}

/** Leads an unavailable tool's description so the limit is read before it is hit. */
export const APP_RUNTIME_UNAVAILABLE_DESCRIPTION_PREFIX = "UNAVAILABLE in this session.";

/**
 * Declare the unsupported state in the tool description instead of only in the
 * tool's result.
 *
 * A runtime that cannot serve app_runtime deliberately keeps this shim loaded
 * rather than dropping the capability, so the agent cannot quietly Bash-start a
 * hidden dev server the App panel would never see. But the descriptions were
 * written as if the tool works, which left the unsupported state *reactive*:
 * the only way to discover it was to call and fail. Production measured
 * 2026-08-06 shows the cost — 17 such calls across 12 sessions in 7 days, every
 * one a wasted turn.
 *
 * Descriptions are the only thing an agent reads before it acts, so the same
 * fact is stated there. The capability is still advertised and the runtime
 * error is unchanged; only the moment the agent learns moves earlier.
 */
export function describeAppRuntimeTool(description: string, env: NodeJS.ProcessEnv = process.env): string {
  const unsupportedReason = env.APP_RUNTIME_UNSUPPORTED_REASON?.trim();
  if (!unsupportedReason) return description;
  return `${APP_RUNTIME_UNAVAILABLE_DESCRIPTION_PREFIX} ${unsupportedReason} Calling this tool returns an error and changes nothing. Original purpose: ${description}`;
}

const provisioningOperationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("install"), packages: z.array(z.string().min(1).max(128)).min(1).max(32) }).strict(),
  z
    .object({
      kind: z.literal("service"),
      name: z.string().min(1).max(128),
      action: z.enum(["start", "stop", "restart", "reload", "status", "enable", "disable"]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("db_mysql"),
      database: z.string().min(1).max(64),
      user: z.string().min(1).max(64),
    })
    .strict(),
  z.object({ kind: z.literal("db_admin"), engine: z.enum(["mysql", "postgres"]) }).strict(),
]);

/** Register every app_runtime tool on a fresh MCP server backed by `resolveHandlers`. */
function createAppRuntimeMcpServer(resolveHandlers: () => Promise<AppRuntimeToolHandlers>) {
  const server = createStudioMcpServer({
    name: "awesomic-app-runtime",
    version: "1.0.0",
  });

  async function runTool(fn: (handlers: AppRuntimeToolHandlers) => Promise<AppRuntimeToolResult>) {
    try {
      return await fn(await resolveHandlers());
    } catch (error) {
      return appRuntimeToolText({ error: error instanceof Error ? error.message : String(error) }, true);
    }
  }

  server.tool(
    APP_RUNTIME_TOOL_NAMES.status,
    describeAppRuntimeTool(
      "Read this chat's app dev-server state: running state, configured command, preview_url, public_url with public_state, preview path, and recent log lines. " +
        'Keywords: is the app running, app status, dev server, preview, localhost, port, server logs, errors, crash, "the app isn\'t loading", blank preview. ' +
        "Call it first when the user says the app is broken, and before retrying a start or stop whose outcome is unclear.",
    ),
    {},
    () => runTool((handlers) => handlers.status({})),
  );

  server.tool(
    APP_RUNTIME_TOOL_NAMES.provision,
    describeAppRuntimeTool(
      "Run one typed, policy-approved provisioning operation on the attached DigitalOcean runtime: install Ubuntu packages, control a system service, create a scoped MySQL database and user (credentials land in .awesomic/db-<database>.env), or grant yourself passwordless MySQL/Postgres admin. " +
        "Keywords: install PHP, Python, Ruby, apt package, toolchain, MySQL, PostgreSQL, Redis, database setup, missing dependency. " +
        "Use it during repository setup when the app needs something not installed yet; reuse healthy services and keep existing data.",
    ),
    {
      operation: provisioningOperationSchema.describe(
        'One operation, e.g. { kind: "install", packages: ["php8.3", "composer"] } (1 to 32 package names), { kind: "service", name: "mysql", action: "start" }, { kind: "db_mysql", database: "app_db", user: "app_user" }, or { kind: "db_admin", engine: "postgres" }. Names are at most 128 characters; database and user names at most 64.',
      ),
    },
    (args) => runTool((handlers) => handlers.provision(args.operation)),
  );

  server.tool(
    APP_RUNTIME_TOOL_NAMES.start,
    describeAppRuntimeTool(
      "Start the app's configured dev server through the App panel lifecycle and return its state, preview_url, public_url, and recent log lines. " +
        "Keywords: run the app, start the server, npm run dev, bun dev, launch, serve, preview, localhost, restart. " +
        `Always use this instead of Bash: a server started in Bash never reaches the App panel. When public_state is live, the app is public at public_url while it runs; tell the user. To restart, call ${APP_RUNTIME_TOOL_NAMES.stop} first.`,
    ),
    {},
    () => runTool((handlers) => handlers.start({})),
  );

  server.tool(
    APP_RUNTIME_TOOL_NAMES.stop,
    describeAppRuntimeTool(
      "Stop the app's dev server through the App panel lifecycle. " +
        "Keywords: stop the app, kill the server, shut down, turn off, free the port, restart. " +
        "Use this instead of killing the process with Bash, which leaves the App panel out of sync.",
    ),
    {},
    () => runTool((handlers) => handlers.stop({})),
  );

  server.tool(
    APP_RUNTIME_TOOL_NAMES.setCommand,
    describeAppRuntimeTool(
      "Save the app's dev-server command in somic.runtime.json; it applies on the next start. " +
        "Keywords: change the start command, dev script, npm run dev, bun run dev, framework command, host, port, somic.runtime.json. " +
        `The server must listen on $HOST and $PORT, which the runtime sets. If the app is already running, call ${APP_RUNTIME_TOOL_NAMES.stop} and ${APP_RUNTIME_TOOL_NAMES.start} afterwards.`,
    ),
    {
      dev_command: z
        .string()
        .min(1)
        .max(500)
        .describe("Single-line command, at most 500 characters, e.g. bun run dev -- --host $HOST --port $PORT"),
    },
    (args) => runTool((handlers) => handlers.setCommand(args)),
  );

  server.tool(
    APP_RUNTIME_TOOL_NAMES.setPreviewPath,
    describeAppRuntimeTool(
      "Set the URL path the App panel preview opens, such as /login or /dashboard; saved in somic.runtime.json. " +
        "Keywords: preview page, open route, start page, default page, App panel URL. " +
        "Use it when the user wants the preview to open on a specific page.",
    ),
    {
      path: z
        .string()
        .min(1)
        .max(200)
        .describe("Absolute URL path starting with /, at most 200 characters, e.g. /login"),
    },
    (args) => runTool((handlers) => handlers.setPreviewPath(args)),
  );

  return server;
}

/** Stand up the app_runtime MCP server on stdio; exits the process if it cannot start. */
export function serveAppRuntimeMcp(resolveHandlers: () => Promise<AppRuntimeToolHandlers>): void {
  const server = createAppRuntimeMcpServer(resolveHandlers);
  server
    .connect(new StdioServerTransport())
    .then(() => console.error("MCP App Runtime server started on stdio"))
    .catch((error: unknown) => {
      console.error("Failed to start MCP App Runtime server:", error);
      process.exit(1);
    });
}

// Only stand up the stdio server when this bundle is the entrypoint; importing it
// (the host entrypoint, the broker-client unit test) must not connect a transport.
// Matches the guard in mcp-templates-rag-client.ts / mcp-project-files-client.ts.
if (import.meta.main) {
  serveAppRuntimeMcp(async () => {
    const handlers = remoteAppRuntimeHandlers();
    if (handlers) return handlers;
    throw new Error(
      "app_runtime has no Studio broker in this runtime: APP_RUNTIME_BROKER_URL and APP_RUNTIME_BROKER_TOKEN are not set.",
    );
  });
}
