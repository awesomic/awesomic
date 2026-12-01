/**
 * A local stand-in for Composio's REST v3.1 and hosted connect page, for tests
 * and manual QA. Production code never imports it; the worker reaches it only
 * when COMPOSIO_BASE_URL points here.
 *
 *   bun worker-engine/src/apps/testing/fake-composio.ts --port 5599 [--host 0.0.0.0]
 *
 * Implements what the connect flow and the catalog sync use: toolkits (the
 * generated ~1,600-entry catalog from `fake-composio-toolkits.ts`, paged by
 * `limit` and `cursor`), auth
 * configs (list with cursor paging, create), connect links, a hosted page with
 * Allow / Cancel (and a key field for API-key apps) that redirects to the
 * stored callback the way Composio does (`status=success|failed` and
 * `connected_account_id`), get / revoke / delete connected account.
 *
 * And what agents' app calls use: tool metadata with hint tags
 * (`GET /tools/:slug`), tool-router sessions (create, PATCH), the session's
 * tool search, and execute (returns `log_id`, `result_type`, `data`). Execute
 * enforces what Composio does: the tool's toolkit is enabled in the session and
 * the pinned account is the session user's and active.
 *
 * And what the daily reconciliation reads: tool-execution logs (`POST
 * /logs/tool_execution` with a time range, a `toolkit_slug` filter and cursor
 * paging; the list omits the session as the documented list example does,
 * `GET /logs/tool_execution/:id` carries `context.session_id`) and the
 * tool-call meter (`POST /project/usage/tool_calls`, grouped by toolkit,
 * successful executions only). Every
 * execute is logged; tests add executions that never went through execute with
 * `addLog`, and calls the meter counted but the logs never showed with
 * `state.meteredExtra`.
 */
import { FAKE_GOOGLE_CALENDAR_DETAIL, type FakeToolkit, fakeToolkitCatalog } from "./fake-composio-toolkits.ts";

export interface FakeAuthConfig {
  id: string;
  toolkit: string;
  is_composio_managed: boolean;
  auth_scheme: string;
  status: "ENABLED" | "DISABLED";
}

export interface FakeAccount {
  id: string;
  user_id: string;
  toolkit: string;
  auth_config_id: string;
  status: "INITIATED" | "ACTIVE" | "FAILED" | "INACTIVE" | "EXPIRED";
  callback_url: string;
  display_name: string | null;
}

export interface FakeTool {
  slug: string;
  name: string;
  description: string;
  toolkit: string;
  tags: string[];
  input_parameters: Record<string, unknown>;
  /** An Instant Tool (runs on Composio's provider account). */
  instant?: boolean;
  /** A no-sign-in toolkit's tool (Hacker News): it runs without any connected account. */
  noAuth?: boolean;
}

export interface FakeTriggerType {
  slug: string;
  name: string;
  description: string;
  toolkit: string;
}

export interface FakeToolSession {
  id: string;
  user_id: string;
  toolkits: string[];
  /** toolkit → account ids */
  connected_accounts: Record<string, string[]>;
  instant: unknown;
  config_version: number;
}

export interface FakeExecution {
  session_id: string;
  tool_slug: string;
  account: string | null;
  log_id: string;
  toolkit: string;
  status: "success" | "failed";
  /** Epoch ms the execution ran. */
  at: number;
  /** Composio user id of the session's person. */
  user_id: string;
  /** An Instant Tool's provider cost (exact USD decimal string), as Composio logs it. */
  instant_charge?: string;
}

/** What one execute returns: tool data, a tool failure, or an HTTP error. */
export type FakeExecuteOutcome =
  | { data: Record<string, unknown> }
  | { failed: string }
  | { blocked: string }
  | { httpStatus: number; retryAfterSeconds?: number; errorSlug?: string; message?: string };

export const FAKE_TOOLS: readonly FakeTool[] = [
  {
    slug: "GMAIL_FETCH_EMAILS",
    name: "Fetch emails",
    description: "Fetch emails from the user's Gmail inbox, newest first, with an optional search query.",
    toolkit: "gmail",
    tags: ["readOnlyHint", "important"],
    input_parameters: {
      type: "object",
      properties: { query: { type: "string" }, max_results: { type: "integer" } },
    },
  },
  {
    slug: "GMAIL_SEND_EMAIL",
    name: "Send email",
    description: "Send an email from the user's Gmail account.",
    toolkit: "gmail",
    tags: ["createHint", "important"],
    input_parameters: {
      type: "object",
      properties: { recipient_email: { type: "string" }, subject: { type: "string" }, body: { type: "string" } },
      required: ["recipient_email", "body"],
    },
  },
  {
    slug: "GMAIL_LIST_LABELS",
    name: "List labels",
    description: "List the labels in the user's Gmail account.",
    toolkit: "gmail",
    tags: [],
    input_parameters: { type: "object", properties: {} },
  },
  {
    slug: "GOOGLECALENDAR_EVENTS_LIST",
    name: "List events",
    description: "List events on the user's Google Calendar in a time range.",
    toolkit: "googlecalendar",
    tags: ["readOnlyHint", "important"],
    input_parameters: { type: "object", properties: { time_min: { type: "string" }, time_max: { type: "string" } } },
  },
  {
    slug: "SLACK_FETCH_CONVERSATION_HISTORY",
    name: "Fetch conversation history",
    description: "Fetch messages from a Slack channel.",
    toolkit: "slack",
    tags: ["readOnlyHint"],
    input_parameters: { type: "object", properties: { channel: { type: "string" } }, required: ["channel"] },
  },
  {
    slug: "SLACK_SEND_MESSAGE",
    name: "Send message",
    description: "Send a message to a Slack channel.",
    toolkit: "slack",
    tags: ["createHint"],
    input_parameters: { type: "object", properties: { channel: { type: "string" }, text: { type: "string" } } },
  },
  {
    slug: "EXA_SEARCH",
    name: "Exa search",
    description: "Search the web with Exa.",
    toolkit: "exa",
    tags: ["readOnlyHint"],
    input_parameters: { type: "object", properties: { query: { type: "string" } } },
    instant: true,
  },
];

const FAKE_DETAIL_TOOLS: readonly FakeTool[] = FAKE_GOOGLE_CALENDAR_DETAIL.actions
  .filter((action) => action.slug !== "GOOGLECALENDAR_EVENTS_LIST")
  .map((action) => ({
    slug: action.slug,
    name: action.name,
    description: action.description,
    toolkit: FAKE_GOOGLE_CALENDAR_DETAIL.toolkit,
    tags: action.important ? ["important"] : [],
    input_parameters: { type: "object", properties: {} },
  }));

const FAKE_TRIGGER_TYPES: readonly FakeTriggerType[] = FAKE_GOOGLE_CALENDAR_DETAIL.triggers.map((trigger) => ({
  ...trigger,
  toolkit: FAKE_GOOGLE_CALENDAR_DETAIL.toolkit,
}));

export interface FakeComposioState {
  /** `GET /toolkits` serves this list in order; tests may replace it. */
  toolkits: FakeToolkit[];
  authConfigs: FakeAuthConfig[];
  accounts: Map<string, FakeAccount>;
  /** link token → account id */
  links: Map<string, string>;
  createdAuthConfigs: number;
  revoked: string[];
  deleted: string[];
  requests: string[];
  tools: FakeTool[];
  triggerTypes: FakeTriggerType[];
  toolSessions: Map<string, FakeToolSession>;
  executions: FakeExecution[];
  /** Extra metered calls per toolkit that no log shows (meter/log drift). */
  meteredExtra: Record<string, number>;
  /** The order the log list pages in; Composio's own order is not documented, so the reconciliation must not depend on it. */
  logOrder: "newest_first" | "oldest_first";
  /** Makes tool search return Composio's HTTP-200 failure envelope. */
  searchFailure: { slug: string; message: string } | null;
  /** Makes the named step (revoke or delete) of every connected account answer this status. */
  accountRemovalFailure: { step: "revoke" | "delete"; status: number } | null;
}

export interface FakeComposioOptions {
  port?: number;
  /** Listen address; `0.0.0.0` lets a containerised worker reach it. */
  hostname?: string;
  /** When set, every API call must carry this x-api-key. */
  apiKey?: string;
  /** Auth config list page size (Composio pages at 50). */
  pageSize?: number;
  /** The toolkit catalog to serve (default: the generated ~1,600-entry one). */
  toolkits?: FakeToolkit[];
  /** Delay before answering auth-config list/create, to widen race windows in tests. */
  authConfigDelayMs?: number;
}

export interface FakeComposio {
  url: string;
  state: FakeComposioState;
  /** Make the account report something else, e.g. another `user_id`. */
  tamperAccount(id: string, patch: Partial<FakeAccount>): void;
  /** An already-active connected account, as a finished connect would leave it. */
  addActiveAccount(input: { id: string; userId: string; toolkit: string }): void;
  /** Log an execution that never went through execute here (a lost reply, a failed charged call, another project's session). */
  addLog(input: Omit<FakeExecution, "log_id" | "account" | "user_id"> & { log_id?: string; user_id?: string }): string;
  /** Decides each execute; default returns a small sample for the tool. Set to change behavior per test. */
  onExecute: (call: { toolSlug: string; arguments: Record<string, unknown> }) => FakeExecuteOutcome;
  stop(): void;
}

const PREFIX = "/api/v3.1";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function notFound(what: string): Response {
  return json({ error: { message: `${what} not found`, code: 404, slug: "not_found", status: 404 } }, 404);
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function accountBody(account: FakeAccount, config: FakeAuthConfig | undefined) {
  return {
    id: account.id,
    user_id: account.user_id,
    status: account.status,
    toolkit: { slug: account.toolkit },
    auth_config: {
      id: account.auth_config_id,
      auth_scheme: config?.auth_scheme ?? "OAUTH2",
      is_composio_managed: config?.is_composio_managed ?? true,
      is_disabled: false,
    },
    alias: null,
    word_id: null,
    state: {
      authScheme: config?.auth_scheme ?? "OAUTH2",
      val: { status: account.status, displayName: account.display_name },
    },
    data: {},
    params: {},
    status_reason: null,
    is_disabled: false,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

function hostedPage(token: string, account: FakeAccount, needsKey: boolean, error?: string): Response {
  const keyField = needsKey
    ? `<label>API key <input name="api_key" type="password" autocomplete="off"></label><br><br>`
    : "";
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Fake Composio</title></head>
<body style="font-family:system-ui;max-width:420px;margin:60px auto;text-align:center">
<h1>Connect ${escapeHtml(account.toolkit)}</h1>
<p>Fake Composio hosted page (local QA). Secured by Composio.</p>
${error ? `<p style="color:#b00">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/link/${encodeURIComponent(token)}">
${keyField}<button name="action" value="allow" type="submit">Allow</button>
<button name="action" value="cancel" type="submit">Cancel</button>
</form></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

function redirectToCallback(account: FakeAccount, status: "success" | "failed"): Response {
  const target = new URL(account.callback_url);
  target.searchParams.set("status", status);
  target.searchParams.set("connected_account_id", account.id);
  return new Response(null, { status: 302, headers: { Location: target.toString() } });
}

export function startFakeComposio(options: FakeComposioOptions = {}): FakeComposio {
  const pageSize = options.pageSize ?? 50;
  const state: FakeComposioState = {
    toolkits: options.toolkits ?? fakeToolkitCatalog(),
    authConfigs: [],
    accounts: new Map(),
    links: new Map(),
    createdAuthConfigs: 0,
    revoked: [],
    deleted: [],
    requests: [],
    tools: [...FAKE_TOOLS, ...FAKE_DETAIL_TOOLS].map((tool) => ({ ...tool })),
    triggerTypes: FAKE_TRIGGER_TYPES.map((trigger) => ({ ...trigger })),
    toolSessions: new Map(),
    executions: [],
    meteredExtra: {},
    logOrder: "newest_first",
    searchFailure: null,
    accountRemovalFailure: null,
  };
  const defaultExecute = (call: { toolSlug: string }): FakeExecuteOutcome => ({
    data: { tool: call.toolSlug, items: [{ id: "1", snippet: "Hello from the fake app" }] },
  });
  let onExecute: (call: { toolSlug: string; arguments: Record<string, unknown> }) => FakeExecuteOutcome =
    defaultExecute;
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}_${(++seq).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const delay = () => (options.authConfigDelayMs ? Bun.sleep(options.authConfigDelayMs) : Promise.resolve());

  async function handleApi(req: Request, url: URL, path: string): Promise<Response> {
    if (options.apiKey && req.headers.get("x-api-key") !== options.apiKey) {
      return json({ error: { message: "bad key", code: 401, slug: "unauthorized", status: 401 } }, 401);
    }
    if (req.method === "GET" && path === "/toolkits") {
      const listed = state.toolkits.filter((t) => !t.retired || url.searchParams.get("include_deprecated") === "true");
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? "20") || 20, 1), 1000);
      const offset = Number(url.searchParams.get("cursor") ?? "0") || 0;
      const next = offset + limit < listed.length ? String(offset + limit) : null;
      // Composio's item carries no retired flag; only the listing it appears in tells.
      const items = listed.slice(offset, offset + limit).map(({ retired: _retired, ...item }) => item);
      return json({ items, next_cursor: next, total_items: listed.length });
    }
    if (req.method === "GET" && path === "/tools") {
      const toolkit = url.searchParams.get("toolkit_slug");
      const important = url.searchParams.get("important") === "true";
      const items = state.tools
        .filter((tool) => (!toolkit || tool.toolkit === toolkit) && (!important || tool.tags.includes("important")))
        .slice(0, Math.min(Number(url.searchParams.get("limit") ?? "50") || 50, 50))
        .map((tool) => ({ ...tool, toolkit: { slug: tool.toolkit, name: tool.toolkit } }));
      return json({ items, next_cursor: null });
    }
    if (req.method === "GET" && path === "/triggers_types") {
      const toolkits = new Set((url.searchParams.get("toolkit_slugs") ?? "").split(",").filter(Boolean));
      const items = state.triggerTypes
        .filter((trigger) => toolkits.size === 0 || toolkits.has(trigger.toolkit))
        .slice(0, Math.min(Number(url.searchParams.get("limit") ?? "50") || 50, 50))
        .map((trigger) => ({ ...trigger, toolkit: { slug: trigger.toolkit } }));
      return json({ items, next_cursor: null });
    }
    if (req.method === "GET" && path === "/auth_configs") {
      await delay();
      const toolkit = url.searchParams.get("toolkit_slug");
      const matching = state.authConfigs.filter((config) => !toolkit || config.toolkit === toolkit);
      const offset = Number(url.searchParams.get("cursor") ?? "0") || 0;
      const page = matching.slice(offset, offset + pageSize);
      const next = offset + pageSize < matching.length ? String(offset + pageSize) : null;
      return json({
        items: page.map((config) => ({
          id: config.id,
          name: `${config.toolkit} config`,
          toolkit: { slug: config.toolkit, logo: "" },
          auth_scheme: config.auth_scheme,
          is_composio_managed: config.is_composio_managed,
          status: config.status,
        })),
        next_cursor: next,
      });
    }
    if (req.method === "POST" && path === "/auth_configs") {
      await delay();
      const body = (await req.json()) as {
        toolkit?: { slug?: string };
        auth_config?: { type?: string; auth_scheme?: string; credentials?: unknown };
      };
      const toolkit = body.toolkit?.slug;
      const type = body.auth_config?.type;
      if (!toolkit || (type !== "use_composio_managed_auth" && type !== "use_custom_auth")) {
        return json({ error: { message: "bad auth config", code: 400, slug: "bad_request", status: 400 } }, 400);
      }
      const config: FakeAuthConfig = {
        id: nextId("ac"),
        toolkit,
        is_composio_managed: type === "use_composio_managed_auth",
        auth_scheme: type === "use_custom_auth" ? (body.auth_config?.auth_scheme ?? "API_KEY") : "OAUTH2",
        status: "ENABLED",
      };
      state.authConfigs.push(config);
      state.createdAuthConfigs += 1;
      return json(
        {
          toolkit: { slug: toolkit },
          auth_config: {
            id: config.id,
            auth_scheme: config.auth_scheme,
            is_composio_managed: config.is_composio_managed,
          },
        },
        201,
      );
    }
    if (req.method === "POST" && path === "/connected_accounts/link") {
      const body = (await req.json()) as { auth_config_id?: string; user_id?: string; callback_url?: string };
      const config = state.authConfigs.find((c) => c.id === body.auth_config_id);
      if (!config) return notFound("auth config");
      if (!body.user_id || !body.callback_url) {
        return json({ error: { message: "missing fields", code: 400, slug: "bad_request", status: 400 } }, 400);
      }
      const account: FakeAccount = {
        id: nextId("ca"),
        user_id: body.user_id,
        toolkit: config.toolkit,
        auth_config_id: config.id,
        status: "INITIATED",
        callback_url: body.callback_url,
        display_name: null,
      };
      const token = nextId("lt");
      state.accounts.set(account.id, account);
      state.links.set(token, account.id);
      return json(
        {
          link_token: token,
          redirect_url: `${url.origin}/link/${token}`,
          expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
          connected_account_id: account.id,
        },
        201,
      );
    }
    const toolMatch = path.match(/^\/tools\/([^/]+)$/);
    if (req.method === "GET" && toolMatch) {
      const tool = state.tools.find((t) => t.slug === decodeURIComponent(toolMatch[1] ?? ""));
      if (!tool) return notFound("tool");
      return json({
        slug: tool.slug,
        name: tool.name,
        description: tool.description,
        toolkit: { slug: tool.toolkit, name: tool.toolkit, logo: "" },
        input_parameters: tool.input_parameters,
        output_parameters: {},
        no_auth: false,
        available_versions: ["latest"],
        version: "latest",
        scopes: [],
        scope_requirements: null,
        tags: tool.tags,
        is_deprecated: false,
        deprecated: {
          displayName: tool.name,
          version: "latest",
          available_versions: [],
          is_deprecated: false,
          toolkit: { logo: "" },
        },
        ...(tool.instant ? { instant: { supported: "true" } } : {}),
      });
    }
    if (
      path === "/logs/tool_execution" ||
      path.startsWith("/logs/tool_execution/") ||
      path === "/project/usage/tool_calls"
    ) {
      return handleLogs(req, path);
    }
    if (path === "/tool_router/session" || path.startsWith("/tool_router/session/")) {
      return handleToolRouter(req, path);
    }
    if (req.method === "GET" && path === "/connected_accounts") {
      const userIds = new Set(url.searchParams.getAll("user_ids").flatMap((value) => value.split(",")));
      const items = [...state.accounts.values()]
        .filter((account) => userIds.size === 0 || userIds.has(account.user_id))
        .map((account) =>
          accountBody(
            account,
            state.authConfigs.find((c) => c.id === account.auth_config_id),
          ),
        );
      return json({ items, next_cursor: null });
    }
    const accountMatch = path.match(/^\/connected_accounts\/([^/]+)(\/revoke)?$/);
    if (accountMatch) {
      const id = decodeURIComponent(accountMatch[1] ?? "");
      const account = state.accounts.get(id);
      if (!account) return notFound("connected account");
      const config = state.authConfigs.find((c) => c.id === account.auth_config_id);
      if (req.method === "GET" && !accountMatch[2]) return json(accountBody(account, config));
      const failure = state.accountRemovalFailure;
      const step = req.method === "POST" && accountMatch[2] ? "revoke" : req.method === "DELETE" ? "delete" : null;
      if (failure && failure.step === step) {
        const error = {
          message: "upstream failed",
          code: failure.status,
          slug: "internal_error",
          status: failure.status,
        };
        return json({ error }, failure.status);
      }
      if (req.method === "POST" && accountMatch[2]) {
        // As Composio documents: only an ACTIVE or already revoked connection can be revoked.
        if (account.status !== "ACTIVE" && !state.revoked.includes(id)) {
          const message = "connection is in a state that cannot be revoked";
          return json({ error: { message, code: 409, slug: "conflict", status: 409 } }, 409);
        }
        account.status = "INACTIVE";
        state.revoked.push(id);
        return json({ success: true });
      }
      if (req.method === "DELETE" && !accountMatch[2]) {
        state.accounts.delete(id);
        state.deleted.push(id);
        return json({ success: true });
      }
    }
    return notFound("route");
  }

  function badRequest(message: string, status = 400): Response {
    return json({ error: { message, code: status, slug: "bad_request", status } }, status);
  }

  function applySessionConfig(session: FakeToolSession, body: Record<string, unknown>): Response | null {
    const toolkits = body.toolkits as { enable?: unknown } | undefined;
    if (toolkits !== undefined) {
      if (!Array.isArray(toolkits?.enable)) return badRequest("toolkits.enable must be a list");
      session.toolkits = toolkits.enable.map(String);
    }
    if (body.connected_accounts !== undefined) {
      const accounts = (body.connected_accounts ?? {}) as Record<string, unknown>;
      for (const [toolkit, ids] of Object.entries(accounts)) {
        if (!Array.isArray(ids) || ids.length !== 1) return badRequest("one account per toolkit");
        const account = state.accounts.get(String(ids[0]));
        if (!account || account.user_id !== session.user_id || account.status !== "ACTIVE") {
          return badRequest("connected account must be active and belong to the session user");
        }
        if (account.toolkit !== toolkit) return badRequest("account toolkit mismatch");
      }
      session.connected_accounts = accounts as Record<string, string[]>;
    }
    if (body.instant !== undefined) session.instant = body.instant;
    return null;
  }

  function sessionBody(session: FakeToolSession) {
    return {
      session_id: session.id,
      mcp: { type: "http", url: `http://fake.invalid/mcp/${session.id}` },
      tool_router_tools: ["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_MANAGE_CONNECTIONS"],
      config: {
        user_id: session.user_id,
        toolkits: { enable: session.toolkits },
        connected_accounts: session.connected_accounts,
        instant: session.instant,
      },
      config_version: session.config_version,
    };
  }

  async function handleToolRouter(req: Request, path: string): Promise<Response> {
    const body = req.method === "GET" || req.method === "DELETE" ? {} : ((await req.json()) as Record<string, unknown>);
    if (req.method === "POST" && path === "/tool_router/session") {
      if (typeof body.user_id !== "string" || !body.user_id) return badRequest("user_id required");
      const session: FakeToolSession = {
        id: nextId("trs"),
        user_id: body.user_id,
        toolkits: [],
        connected_accounts: {},
        instant: {},
        config_version: 1,
      };
      const refused = applySessionConfig(session, body);
      if (refused) return refused;
      state.toolSessions.set(session.id, session);
      return json(sessionBody(session), 201);
    }
    const match = path.match(/^\/tool_router\/session\/([^/]+)(\/search|\/execute)?$/);
    const session = match ? state.toolSessions.get(decodeURIComponent(match[1] ?? "")) : undefined;
    if (!match || !session) return notFound("session");
    const action = match[2];
    if (req.method === "PATCH" && !action) {
      const refused = applySessionConfig(session, body);
      if (refused) return refused;
      session.config_version += 1;
      return json(sessionBody(session));
    }
    if (req.method === "POST" && action === "/search") {
      const queries = Array.isArray(body.queries) ? (body.queries as Array<{ use_case?: string }>) : [];
      if (state.searchFailure) {
        return json({ success: false, error: state.searchFailure, results: [] });
      }
      const enabled = state.tools.filter((tool) => session.toolkits.includes(tool.toolkit));
      const results = queries.map((query, index) => {
        const words = String(query.use_case ?? "")
          .toLowerCase()
          .split(/\W+/)
          .filter((word) => word.length > 2);
        const matching = enabled.filter((tool) =>
          words.some((word) => `${tool.slug} ${tool.description}`.toLowerCase().includes(word)),
        );
        const primary = (matching.length > 0 ? matching : enabled).map((tool) => tool.slug);
        return {
          index: index + 1,
          use_case: query.use_case ?? "",
          primary_tool_slugs: primary.slice(0, 3),
          related_tool_slugs: primary.slice(3),
          toolkits: [...new Set(enabled.map((tool) => tool.toolkit))],
        };
      });
      return json({
        success: true,
        error: null,
        results,
        toolkit_connection_statuses: [],
        tool_schemas: Object.fromEntries(
          enabled.map((tool) => [
            tool.slug,
            { toolkit: tool.toolkit.toUpperCase(), tool_slug: tool.slug, description: tool.description },
          ]),
        ),
        time_info: { current_time_utc: new Date().toISOString(), current_time_utc_epoch_seconds: 0, message: "" },
        session: { id: session.id, generate_id: false, instructions: "" },
        next_steps_guidance: [],
      });
    }
    if (req.method === "POST" && action === "/execute") {
      const slug = typeof body.tool_slug === "string" ? body.tool_slug : "";
      const tool = state.tools.find((t) => t.slug === slug);
      if (!tool) return notFound("tool");
      if (!session.toolkits.includes(tool.toolkit)) return badRequest("toolkit not enabled in this session", 403);
      // Like Composio: execute's `account` wants an account id or alias, never a
      // connected account id; the session's pinned account is what runs.
      if (body.account !== undefined) return badRequest("ToolRouterV2_BadRequest: invalid account", 400);
      const account = session.connected_accounts[tool.toolkit]?.[0] ?? null;
      if (tool.noAuth !== true && !account) {
        return badRequest("account is not pinned in this session", 403);
      }
      const outcome = onExecute({ toolSlug: slug, arguments: (body.arguments ?? {}) as Record<string, unknown> });
      if ("httpStatus" in outcome) {
        return new Response(
          JSON.stringify({
            error: {
              message: outcome.message ?? "Service unavailable",
              code: outcome.httpStatus,
              slug: outcome.errorSlug ?? `http_${outcome.httpStatus}`,
              status: outcome.httpStatus,
            },
          }),
          {
            status: outcome.httpStatus,
            headers: {
              "Content-Type": "application/json",
              ...(outcome.retryAfterSeconds !== undefined ? { "Retry-After": String(outcome.retryAfterSeconds) } : {}),
            },
          },
        );
      }
      if ("blocked" in outcome) return json({ result_type: "blocked", data: {}, error: outcome.blocked });
      const logId = nextId("log");
      state.executions.push({
        session_id: session.id,
        tool_slug: slug,
        account,
        log_id: logId,
        toolkit: tool.toolkit,
        status: "failed" in outcome ? "failed" : "success",
        at: Date.now(),
        user_id: session.user_id,
      });
      if ("failed" in outcome) return json({ result_type: "failed", data: {}, error: outcome.failed, log_id: logId });
      return json({ result_type: "completed", data: outcome.data, error: null, log_id: logId });
    }
    return notFound("route");
  }

  function logEntry(execution: FakeExecution, detail: boolean) {
    return {
      id: execution.log_id,
      timestamp: new Date(execution.at).toISOString(),
      type: "tool.execution",
      status: execution.status,
      level: execution.status === "success" ? "info" : "error",
      message: `${execution.tool_slug} ${execution.status === "success" ? "succeeded" : "failed"}`,
      metadata: {
        tool: execution.tool_slug,
        toolkit: execution.toolkit,
        user_id: execution.user_id,
        connected_account_id: execution.account,
        credential_source: execution.instant_charge !== undefined ? "instant_account" : "connected_account",
        ...(execution.instant_charge !== undefined ? { instant_charge: execution.instant_charge } : {}),
      },
      metrics: { duration_ms: 120 },
      parent: null,
      ...(detail
        ? {
            timings: { start_time: execution.at, end_time: execution.at + 120 },
            context: { session_id: execution.session_id, trace_id: `tr_${execution.log_id}` },
            source: { host: "fake", framework: "rest", language: "ts" },
            data: {},
          }
        : {}),
    };
  }

  function inRange(body: Record<string, unknown>, execution: FakeExecution, fromKey: "from", toKey: "to") {
    const from = Number(body[fromKey] ?? 0);
    const to = Number(body[toKey] ?? Number.MAX_SAFE_INTEGER);
    return execution.at >= from && execution.at < to;
  }

  async function handleLogs(req: Request, path: string): Promise<Response> {
    const detail = path.match(/^\/logs\/tool_execution\/([^/]+)$/);
    if (req.method === "GET" && detail) {
      const execution = state.executions.find((e) => e.log_id === decodeURIComponent(detail[1] ?? ""));
      return execution ? json(logEntry(execution, true)) : notFound("log");
    }
    if (req.method !== "POST") return notFound("route");
    const body = (await req.json()) as Record<string, unknown>;
    if (path === "/logs/tool_execution") {
      const range = (body.time_range ?? {}) as Record<string, unknown>;
      const filters = Array.isArray(body.filters) ? (body.filters as Array<Record<string, unknown>>) : [];
      const toolkit = filters.find((f) => f.field === "toolkit_slug" && f.operator === "==")?.value;
      const matching = state.executions
        .filter((e) => inRange(range, e, "from", "to") && (toolkit === undefined || e.toolkit === toolkit))
        .sort(
          (a, b) => (state.logOrder === "oldest_first" ? a.at - b.at : b.at - a.at) || a.log_id.localeCompare(b.log_id),
        );
      const limit = Math.max(1, Number(body.limit ?? 20));
      const offset = Number(body.cursor ?? 0) || 0;
      const next = offset + limit < matching.length ? String(offset + limit) : null;
      return json({ logs: matching.slice(offset, offset + limit).map((e) => logEntry(e, false)), next_cursor: next });
    }
    const groups = new Map<string, number>();
    // As the live meter does (checked 2026-10-14): failed executions are not metered.
    for (const execution of state.executions) {
      if (execution.status === "success" && inRange(body, execution, "from", "to"))
        groups.set(execution.toolkit, (groups.get(execution.toolkit) ?? 0) + 1);
    }
    for (const [toolkit, extra] of Object.entries(state.meteredExtra)) {
      groups.set(toolkit, (groups.get(toolkit) ?? 0) + extra);
    }
    const total = [...groups.values()].reduce((sum, value) => sum + value, 0);
    return json({
      entity_type: "tool_calls",
      unit: "count",
      total_quantity: String(total),
      event_count: total,
      groups: [...groups.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([key, value]) => ({ key, total_quantity: String(value), event_count: value })),
    });
  }

  async function handleHosted(req: Request, token: string): Promise<Response> {
    const accountId = state.links.get(token);
    const account = accountId ? state.accounts.get(accountId) : undefined;
    if (!account || account.status !== "INITIATED") {
      return new Response("This link has expired or was used.", { status: 410 });
    }
    const config = state.authConfigs.find((c) => c.id === account.auth_config_id);
    const needsKey = config?.auth_scheme !== "OAUTH2";
    if (req.method === "GET") return hostedPage(token, account, needsKey);
    const form = await req.formData();
    if (form.get("action") === "cancel") {
      account.status = "FAILED";
      return redirectToCallback(account, "failed");
    }
    if (needsKey && !String(form.get("api_key") ?? "").trim()) {
      return hostedPage(token, account, needsKey, "Enter your API key.");
    }
    account.status = "ACTIVE";
    account.display_name = needsKey ? `${account.toolkit} key` : `qa+${account.toolkit}@example.test`;
    return redirectToCallback(account, "success");
  }

  const server = Bun.serve({
    port: options.port ?? 0,
    hostname: options.hostname ?? "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      state.requests.push(`${req.method} ${url.pathname}`);
      if (url.pathname.startsWith(`${PREFIX}/`)) return handleApi(req, url, url.pathname.slice(PREFIX.length));
      const hosted = url.pathname.match(/^\/link\/([^/]+)$/);
      if (hosted && (req.method === "GET" || req.method === "POST")) {
        return handleHosted(req, decodeURIComponent(hosted[1] ?? ""));
      }
      return new Response("Not found", { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    state,
    tamperAccount(id, patch) {
      const account = state.accounts.get(id);
      if (account) Object.assign(account, patch);
    },
    addActiveAccount({ id, userId, toolkit }) {
      state.accounts.set(id, {
        id,
        user_id: userId,
        toolkit,
        auth_config_id: "ac_fake",
        status: "ACTIVE",
        callback_url: "http://fake.invalid/callback",
        display_name: `qa+${toolkit}@example.test`,
      });
    },
    addLog(input) {
      const logId = input.log_id ?? nextId("log");
      state.executions.push({
        ...input,
        log_id: logId,
        account: null,
        user_id: input.user_id ?? "studio_user_unknown",
      });
      return logId;
    },
    get onExecute() {
      return onExecute;
    },
    set onExecute(handler) {
      onExecute = handler;
    },
    stop() {
      server.stop(true);
    },
  };
}

if (import.meta.main) {
  const flag = (name: string) => {
    const index = process.argv.indexOf(name);
    return index >= 0 ? process.argv[index + 1] : undefined;
  };
  const fake = startFakeComposio({ port: Number(flag("--port") ?? 5599), hostname: flag("--host") });
  console.log(`Fake Composio listening on ${fake.url} (set COMPOSIO_BASE_URL=${fake.url})`);
}
