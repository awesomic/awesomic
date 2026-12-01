/**
 * The Composio endpoints agents' app calls use (REST v3.1, tool-router
 * sessions and tool metadata), over the same transport as the connect flow.
 * Every response is parsed here, nested fields included; callers only see
 * typed values or a `ComposioError`.
 *
 * Nothing here retries a POST: an execution has no idempotency key, so a
 * repeat could act twice. The apps service decides when a read may be retried.
 */
import {
  COMPOSIO_AGENT_CALL_MAX_BYTES,
  type ComposioClientOptions,
  ComposioError,
  type ComposioTransport,
  createComposioTransport,
  isObject,
  malformed,
  nonEmptyString,
} from "./composio-client.ts";

/** What one tool-router session may reach: these toolkits, each pinned to the person's connected account. */
export interface ComposioSessionScope {
  /** toolkit slug → the person's connected account id for it; null for a no-sign-in app. */
  accounts: Readonly<Record<string, string | null>>;
}

export interface ComposioToolMeta {
  slug: string;
  name: string;
  description: string;
  toolkit: string;
  /** Composio's hint tags (`readOnlyHint`, `createHint`, …); classification reads these. */
  tags: string[];
  inputParameters: Record<string, unknown>;
  isDeprecated: boolean;
  /** Runs on Composio's own provider account and bills its cost (an Instant Tool). */
  instant: boolean;
}

interface ComposioSearchHit {
  toolSlug: string;
  /** From the search's schema map; null when Composio did not name it. */
  toolkit: string | null;
  description: string | null;
}

export type ComposioExecution =
  | {
      resultType: "completed";
      data: Record<string, unknown>;
      error: string | null;
      logId: string;
      /** Present only for an Instant Tool; we never run those, so its presence is an alarm. */
      instantChargeUsd: string | null;
    }
  | {
      resultType: "failed";
      data: Record<string, unknown>;
      error: string | null;
      logId: string | null;
      instantChargeUsd: string | null;
    }
  | { resultType: "input_required" }
  | { resultType: "blocked"; error: string | null; logId: string | null };

export interface ComposioToolRouter {
  createSession(composioUserId: string, scope: ComposioSessionScope): Promise<{ sessionId: string }>;
  updateSession(sessionId: string, scope: ComposioSessionScope): Promise<void>;
  search(sessionId: string, query: string): Promise<ComposioSearchHit[]>;
  execute(
    sessionId: string,
    /**
     * The session already pins the person's connected account per toolkit
     * (`connected_accounts`). Execute takes no account: Composio's `account`
     * field wants its own account id or alias, and a connected account id there
     * is refused as `ToolRouterV2_BadRequest`.
     */
    input: { toolSlug: string; arguments: Record<string, unknown> },
    /** The call's deadline; the app runs inside it, so it is longer than the bookkeeping default. */
    options: { signal: AbortSignal },
  ): Promise<ComposioExecution>;
  getTool(toolSlug: string): Promise<ComposioToolMeta>;
}

/**
 * The session's whole configuration, sent on create and on every update so
 * a PATCH can never leave an older toolkit or account enabled. Composio's own
 * connection management, workbench and Instant Tools are off: the agent only
 * reaches apps the person connected in Studio, on their own accounts.
 */
function sessionBody(scope: ComposioSessionScope) {
  const toolkits = Object.keys(scope.accounts).sort();
  const pinned = toolkits.flatMap((toolkit) => {
    const account = scope.accounts[toolkit];
    return account ? [[toolkit, [account]] as const] : [];
  });
  return {
    toolkits: { enable: toolkits },
    connected_accounts: Object.fromEntries(pinned),
    manage_connections: { enable: false },
    workbench: { enable: false },
    instant: false,
  };
}

function parseSessionId(body: unknown): { sessionId: string } {
  if (!isObject(body) || !nonEmptyString(body.session_id)) throw malformed("tool router session");
  return { sessionId: body.session_id };
}

function stringArray(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw malformed(what);
  return value;
}

function parseSearch(body: unknown): ComposioSearchHit[] {
  const searchError = isObject(body) ? body.error : null;
  const hasSearchError = nonEmptyString(searchError) || (isObject(searchError) && Object.keys(searchError).length > 0);
  if (isObject(body) && (body.success === false || hasSearchError)) {
    const nested = isObject(body.error) ? body.error : null;
    const slug = nested && nonEmptyString(nested.slug) ? nested.slug.slice(0, 64) : "search_failed";
    const detail =
      typeof body.error === "string"
        ? body.error
        : nested && nonEmptyString(nested.message)
          ? nested.message
          : "Tool search failed";
    throw new ComposioError("Composio tool search failed", 0, slug, null, detail);
  }
  if (!isObject(body) || !Array.isArray(body.results)) throw malformed("tool search");
  const schemas = isObject(body.tool_schemas) ? body.tool_schemas : {};
  const ordered: string[] = [];
  for (const result of body.results) {
    if (!isObject(result)) throw malformed("tool search result");
    ordered.push(...stringArray(result.primary_tool_slugs, "tool search primary slugs"));
    ordered.push(...stringArray(result.related_tool_slugs ?? [], "tool search related slugs"));
  }
  return [...new Set(ordered.filter(nonEmptyString))].map((toolSlug) => {
    const schema = schemas[toolSlug];
    return {
      toolSlug,
      toolkit: isObject(schema) && nonEmptyString(schema.toolkit) ? schema.toolkit.toLowerCase() : null,
      description: isObject(schema) && nonEmptyString(schema.description) ? schema.description : null,
    };
  });
}

function parseExecution(body: unknown): ComposioExecution {
  if (!isObject(body)) throw malformed("tool execution");
  if (body.result_type === "input_required") return { resultType: "input_required" };
  if (body.result_type !== "completed" && body.result_type !== "failed" && body.result_type !== "blocked") {
    throw malformed("tool execution result");
  }
  if (body.error !== null && body.error !== undefined && typeof body.error !== "string") {
    throw malformed("tool execution error");
  }
  if (body.result_type === "blocked") {
    const reason = typeof body.error === "string" ? body.error : typeof body.reason === "string" ? body.reason : null;
    return { resultType: "blocked", error: reason, logId: nonEmptyString(body.log_id) ? body.log_id : null };
  }
  if (body.result_type === "completed" && !nonEmptyString(body.log_id)) throw malformed("tool execution log id");
  const charge = body.instant_charge;
  const common = {
    data: isObject(body.data) ? body.data : {},
    error: typeof body.error === "string" ? body.error : null,
    instantChargeUsd: isObject(charge) && nonEmptyString(charge.amount) ? charge.amount : null,
  };
  return body.result_type === "completed"
    ? { resultType: "completed", ...common, logId: body.log_id as string }
    : { resultType: "failed", ...common, logId: nonEmptyString(body.log_id) ? body.log_id : null };
}

function parseTool(body: unknown): ComposioToolMeta {
  if (!isObject(body) || !nonEmptyString(body.slug)) throw malformed("tool");
  if (!isObject(body.toolkit) || !nonEmptyString(body.toolkit.slug)) throw malformed("tool toolkit");
  const tags = body.tags === undefined || body.tags === null ? [] : stringArray(body.tags, "tool tags");
  return {
    slug: body.slug,
    name: nonEmptyString(body.name) ? body.name : body.slug,
    description: typeof body.description === "string" ? body.description : "",
    toolkit: body.toolkit.slug.toLowerCase(),
    tags,
    inputParameters: isObject(body.input_parameters) ? body.input_parameters : {},
    // Composio sends both; the nested one is the versioned tool's own flag.
    isDeprecated: body.is_deprecated === true || (isObject(body.deprecated) && body.deprecated.is_deprecated === true),
    instant: isObject(body.instant),
  };
}

export function createComposioToolRouter(
  options: ComposioClientOptions | { transport: ComposioTransport },
): ComposioToolRouter {
  const { request } = "transport" in options ? options.transport : createComposioTransport(options);
  const sessionPath = (id: string) => `/tool_router/session/${encodeURIComponent(id)}`;
  return {
    async createSession(composioUserId, scope) {
      return parseSessionId(
        await request("POST", "/tool_router/session", { user_id: composioUserId, ...sessionBody(scope) }),
      );
    },

    async updateSession(sessionId, scope) {
      parseSessionId(await request("PATCH", sessionPath(sessionId), sessionBody(scope)));
    },

    async search(sessionId, query) {
      return parseSearch(
        await request(
          "POST",
          `${sessionPath(sessionId)}/search`,
          { queries: [{ use_case: query }] },
          { maxBytes: COMPOSIO_AGENT_CALL_MAX_BYTES },
        ),
      );
    },

    async execute(sessionId, input, { signal }) {
      return parseExecution(
        await request(
          "POST",
          `${sessionPath(sessionId)}/execute`,
          { tool_slug: input.toolSlug, arguments: input.arguments },
          { maxBytes: COMPOSIO_AGENT_CALL_MAX_BYTES, signal },
        ),
      );
    },

    async getTool(toolSlug) {
      return parseTool(
        await request("GET", `/tools/${encodeURIComponent(toolSlug)}`, undefined, {
          maxBytes: COMPOSIO_AGENT_CALL_MAX_BYTES,
        }),
      );
    },
  };
}
