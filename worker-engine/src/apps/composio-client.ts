/**
 * Composio REST v3.1 over `fetch` (no SDK). Every response is parsed once here,
 * nested fields included, so callers only ever see typed values or a
 * `ComposioError`. Only the endpoints the connect flow and the catalog sync
 * use are exposed here; agents' app calls (tool-router sessions, tools) share
 * the same transport in `composio-tool-router.ts`.
 *
 * Retries: a 429 on an idempotent GET is retried once after `Retry-After`
 * (capped). Writes are never retried — Composio has no idempotency key, and a
 * repeated create or link would leave a second auth config or connection.
 */

import { agentToolText } from "./agent-bound-content.ts";
import { TOOLKIT_SLUG_PATTERN } from "./app-wire.ts";

const API_PREFIX = "/api/v3.1";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RETRY_AFTER_MS = 10_000;
const DEFAULT_RETRY_AFTER_MS = 1_000;
/**
 * The most of one response body we read; a larger body is refused while
 * streaming, never buffered whole. Bookkeeping calls (connections, usage
 * logs) get 16 MB; an agent's app calls ask for less
 * (`COMPOSIO_AGENT_CALL_MAX_BYTES`), and the catalog's 1,000-toolkit page for
 * more.
 */
const COMPOSIO_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;
/**
 * An agent's tool search, tool metadata or execution. Results reach the agent
 * capped at 64 KB and schemas at 16 KB, so 4 MB is far past any useful answer.
 */
export const COMPOSIO_AGENT_CALL_MAX_BYTES = 4 * 1024 * 1024;
const TOOLKIT_PAGE_MAX_BYTES = 32 * 1024 * 1024;
/** `ComposioError.code` when a body passed its cap: the request may have run, its answer was not read. */
export const RESPONSE_TOO_LARGE_CODE = "response_too_large";
/** `ComposioError.code` when the request's time budget ran out first: it may have run, no answer came back. */
export const REQUEST_TIMEOUT_CODE = "request_timeout";

export class ComposioError extends Error {
  constructor(
    message: string,
    /** HTTP status, or 0 when no usable response arrived (network, timeout, malformed body). */
    readonly status: number,
    /** Composio's error slug when it sent one, else a local reason code. */
    readonly code: string,
    /** For a 429/5xx: how long Composio asked us to wait (`Retry-After`, capped). */
    readonly retryAfterMs: number | null = null,
    /** Untrusted provider detail. Callers must sanitize it before logs or agent output. */
    readonly detail: string | null = null,
  ) {
    super(message);
    this.name = "ComposioError";
  }
}

/**
 * Composio answered with a refusal (a 4xx other than timeout or rate limit),
 * so the request never reached the app. Anything else — a timeout, a 5xx, no
 * usable reply — may have reached it.
 */
export function isComposioRefusal(err: unknown): boolean {
  return (
    err instanceof ComposioError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429
  );
}

export interface ComposioAuthConfig {
  id: string;
  toolkitSlug: string;
  authScheme: string | null;
  isComposioManaged: boolean;
  /** `ENABLED` / `DISABLED` as Composio reports it; null when omitted. */
  status: string | null;
}

interface ComposioAuthConfigPage {
  items: ComposioAuthConfig[];
  nextCursor: string | null;
}

type ComposioAuthConfigRequest =
  | { type: "use_composio_managed_auth" }
  | { type: "use_custom_auth"; authScheme: string };

interface ComposioConnectLink {
  redirectUrl: string;
  connectedAccountId: string;
  expiresAt: string;
}

interface ComposioConnectedAccount {
  id: string;
  userId: string;
  /** Upper-case Composio status (`INITIATED`, `ACTIVE`, `EXPIRED`, …). */
  status: string;
  toolkitSlug: string;
  authConfigId: string;
  /** A human label for the owner: Composio's display name, else the alias. Never trusted for identity. */
  label: string | null;
}

/** One toolkit from `GET /toolkits`, as the catalog sync needs it. */
export interface ComposioToolkit {
  slug: string;
  name: string;
  description: string;
  logoUrl: string | null;
  /** Composio's category names (ids when a category has no name). */
  categories: string[];
  toolsCount: number;
  /** Upper-case scheme names, e.g. `OAUTH2`, `API_KEY`. */
  authSchemes: string[];
  /** The subset Composio offers its own OAuth app for (one-click sign-in). */
  managedAuthSchemes: string[];
  noAuth: boolean;
  /**
   * Composio retired it. Its item carries no flag (its `deprecated` field is a
   * `{ toolkitId }` reference on every toolkit); a retired toolkit is simply
   * absent unless `include_deprecated=true`. The parser leaves this false and
   * the catalog sync sets it from the two listings.
   */
  deprecated: boolean;
  /**
   * Per scheme, the fields an auth config needs at creation, when Composio
   * lists them (`auth_config_details`). A key scheme that needs any cannot be
   * created with empty credentials.
   */
  authConfigFields: Record<string, string[]>;
}

interface ComposioToolkitPage {
  items: ComposioToolkit[];
  nextCursor: string | null;
  /** Entries dropped because they were malformed (bad slug, no name). */
  skipped: number;
}

export interface ComposioClient {
  listToolkits(cursor: string | null, options: { includeDeprecated: boolean }): Promise<ComposioToolkitPage>;
  listAuthConfigs(toolkitSlug: string, cursor?: string | null): Promise<ComposioAuthConfigPage>;
  createAuthConfig(toolkitSlug: string, request: ComposioAuthConfigRequest): Promise<{ id: string }>;
  createConnectLink(input: { authConfigId: string; userId: string; callbackUrl: string }): Promise<ComposioConnectLink>;
  getConnectedAccount(id: string): Promise<ComposioConnectedAccount>;
  /** One page of the connected-account ids Composio holds for one of its user ids. */
  listConnectedAccountIds(userId: string, cursor: string | null): Promise<ComposioConnectedAccountIdPage>;
  revokeConnectedAccount(id: string): Promise<void>;
  deleteConnectedAccount(id: string): Promise<void>;
  listImportantTools(toolkitSlug: string): Promise<ComposioDetailItem[]>;
  listTriggerTypes(toolkitSlug: string): Promise<ComposioDetailItem[]>;
}

export interface ComposioDetailItem {
  name: string;
  description: string;
}

export interface ComposioConnectedAccountIdPage {
  ids: string[];
  nextCursor: string | null;
}

export interface ComposioClientOptions {
  apiKey: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function malformed(what: string): ComposioError {
  return new ComposioError(`Composio returned a malformed ${what}`, 0, "malformed_response");
}

function parseAuthConfig(value: unknown): ComposioAuthConfig {
  if (!isObject(value) || !nonEmptyString(value.id)) throw malformed("auth config");
  const toolkit = value.toolkit;
  if (!isObject(toolkit) || !nonEmptyString(toolkit.slug)) throw malformed("auth config toolkit");
  if (typeof value.is_composio_managed !== "boolean") throw malformed("auth config managed flag");
  if (value.auth_scheme !== undefined && value.auth_scheme !== null && typeof value.auth_scheme !== "string") {
    throw malformed("auth config scheme");
  }
  if (value.status !== undefined && value.status !== null && typeof value.status !== "string") {
    throw malformed("auth config status");
  }
  return {
    id: value.id,
    toolkitSlug: toolkit.slug,
    authScheme: typeof value.auth_scheme === "string" ? value.auth_scheme : null,
    isComposioManaged: value.is_composio_managed,
    status: typeof value.status === "string" ? value.status : null,
  };
}

function parseAuthConfigPage(body: unknown): ComposioAuthConfigPage {
  if (!isObject(body) || !Array.isArray(body.items)) throw malformed("auth config list");
  const next = body.next_cursor;
  if (next !== undefined && next !== null && typeof next !== "string") throw malformed("auth config cursor");
  return { items: body.items.map(parseAuthConfig), nextCursor: nonEmptyString(next) ? next : null };
}

function parseCreatedAuthConfig(body: unknown): { id: string } {
  if (!isObject(body) || !isObject(body.auth_config) || !nonEmptyString(body.auth_config.id)) {
    throw malformed("created auth config");
  }
  return { id: body.auth_config.id };
}

function parseHttpUrl(value: unknown, what: string): string {
  if (!nonEmptyString(value)) throw malformed(what);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw malformed(what);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw malformed(what);
  return url.toString();
}

function parseConnectLink(body: unknown): ComposioConnectLink {
  if (!isObject(body)) throw malformed("connect link");
  if (!nonEmptyString(body.connected_account_id)) throw malformed("connect link account id");
  if (!nonEmptyString(body.expires_at)) throw malformed("connect link expiry");
  return {
    redirectUrl: parseHttpUrl(body.redirect_url, "connect link redirect"),
    connectedAccountId: body.connected_account_id,
    expiresAt: body.expires_at,
  };
}

function parseConnectedAccount(body: unknown): ComposioConnectedAccount {
  if (!isObject(body) || !nonEmptyString(body.id)) throw malformed("connected account");
  if (!nonEmptyString(body.user_id)) throw malformed("connected account user id");
  if (!nonEmptyString(body.status)) throw malformed("connected account status");
  if (!isObject(body.toolkit) || !nonEmptyString(body.toolkit.slug)) throw malformed("connected account toolkit");
  if (!isObject(body.auth_config) || !nonEmptyString(body.auth_config.id)) {
    throw malformed("connected account auth config");
  }
  const state = isObject(body.state) && isObject(body.state.val) ? body.state.val : null;
  const displayName = state && nonEmptyString(state.displayName) ? state.displayName : null;
  const alias = nonEmptyString(body.alias) ? body.alias : null;
  const label = (displayName ?? alias)?.slice(0, 200) ?? null;
  return {
    id: body.id,
    userId: body.user_id,
    status: body.status.toUpperCase(),
    toolkitSlug: body.toolkit.slug,
    authConfigId: body.auth_config.id,
    label,
  };
}

/** Only items Composio says belong to `userId` count: a filter it ignored must not widen a deletion. */
function parseConnectedAccountIdPage(body: unknown, userId: string): ComposioConnectedAccountIdPage {
  if (!isObject(body) || !Array.isArray(body.items)) throw malformed("connected account list");
  const ids: string[] = [];
  for (const item of body.items) {
    if (!isObject(item) || !nonEmptyString(item.id)) throw malformed("connected account list item");
    if (item.user_id === userId) ids.push(item.id);
  }
  return { ids, nextCursor: nonEmptyString(body.next_cursor) ? body.next_cursor : null };
}

const MAX_TOOLKIT_NAME = 120;
const MAX_TOOLKIT_DESCRIPTION = 500;

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(nonEmptyString).map((item) => item.toUpperCase());
}

function categoryNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const item of value) {
    if (nonEmptyString(item)) names.push(item);
    else if (isObject(item) && nonEmptyString(item.name)) names.push(item.name);
    else if (isObject(item) && nonEmptyString(item.id)) names.push(item.id);
  }
  return names;
}

/** `auth_config_details: [{ mode, fields: { auth_config_creation: { required: [{ name }] } } }]`. */
function authConfigFields(value: unknown): Record<string, string[]> {
  const fields: Record<string, string[]> = {};
  if (!Array.isArray(value)) return fields;
  for (const detail of value) {
    if (!isObject(detail) || !nonEmptyString(detail.mode)) continue;
    const creation = isObject(detail.fields) ? detail.fields.auth_config_creation : null;
    const required = isObject(creation) && Array.isArray(creation.required) ? creation.required : [];
    fields[detail.mode.toUpperCase()] = required
      .map((field) => (isObject(field) && nonEmptyString(field.name) ? field.name : null))
      .filter((name): name is string => name !== null);
  }
  return fields;
}

/** One toolkit, or null when it is unusable (the page keeps going without it). */
function parseToolkit(value: unknown): ComposioToolkit | null {
  if (!isObject(value) || !nonEmptyString(value.slug) || !nonEmptyString(value.name)) return null;
  const slug = value.slug.toLowerCase();
  if (!TOOLKIT_SLUG_PATTERN.test(slug)) return null;
  const meta = isObject(value.meta) ? value.meta : {};
  const logo = nonEmptyString(meta.logo) && /^https:\/\//.test(meta.logo) ? meta.logo : null;
  const tools = typeof meta.tools_count === "number" && Number.isFinite(meta.tools_count) ? meta.tools_count : 0;
  return {
    slug,
    name: value.name.trim().slice(0, MAX_TOOLKIT_NAME),
    description: nonEmptyString(meta.description) ? meta.description.trim().slice(0, MAX_TOOLKIT_DESCRIPTION) : "",
    logoUrl: logo,
    categories: categoryNames(meta.categories),
    toolsCount: Math.max(0, Math.floor(tools)),
    authSchemes: stringList(value.auth_schemes),
    managedAuthSchemes: stringList(value.composio_managed_auth_schemes),
    noAuth: value.no_auth === true,
    deprecated: false,
    authConfigFields: authConfigFields(value.auth_config_details),
  };
}

function parseToolkitPage(body: unknown): ComposioToolkitPage {
  if (!isObject(body) || !Array.isArray(body.items)) throw malformed("toolkit list");
  const next = body.next_cursor;
  if (next !== undefined && next !== null && typeof next !== "string") throw malformed("toolkit cursor");
  const items: ComposioToolkit[] = [];
  for (const raw of body.items) {
    const toolkit = parseToolkit(raw);
    if (toolkit) items.push(toolkit);
  }
  return { items, nextCursor: nonEmptyString(next) ? next : null, skipped: body.items.length - items.length };
}

const DETAIL_ITEM_LIMIT = 50;
const DETAIL_NAME_MAX_CHARS = 120;
const DETAIL_DESCRIPTION_MAX_CHARS = 400;

function detailPath(toolkitSlug: string, kind: "tools" | "triggers_types"): string {
  if (!TOOLKIT_SLUG_PATTERN.test(toolkitSlug)) {
    throw new ComposioError("Invalid toolkit slug", 400, "invalid_toolkit");
  }
  const query = new URLSearchParams({ limit: String(DETAIL_ITEM_LIMIT) });
  query.set(kind === "tools" ? "toolkit_slug" : "toolkit_slugs", toolkitSlug);
  if (kind === "tools") query.set("important", "true");
  return `/${kind}?${query}`;
}

function parseDetailItems(body: unknown, toolkitSlug: string, what: string): ComposioDetailItem[] {
  if (!isObject(body) || !Array.isArray(body.items)) throw malformed(what);
  const items: ComposioDetailItem[] = [];
  for (const item of body.items.slice(0, DETAIL_ITEM_LIMIT)) {
    if (!isObject(item) || !nonEmptyString(item.name)) continue;
    const toolkit = isObject(item.toolkit) && nonEmptyString(item.toolkit.slug) ? item.toolkit.slug : null;
    if (toolkit !== toolkitSlug) continue;
    items.push({
      name: agentToolText(item.name, DETAIL_NAME_MAX_CHARS),
      description: agentToolText(
        nonEmptyString(item.description) ? item.description : "",
        DETAIL_DESCRIPTION_MAX_CHARS,
      ),
    });
  }
  return items;
}

function errorCode(body: unknown, status: number): string {
  if (isObject(body) && isObject(body.error) && nonEmptyString(body.error.slug)) return body.error.slug.slice(0, 64);
  return `http_${status}`;
}

function errorDetail(body: unknown): string | null {
  if (!isObject(body)) return null;
  if (typeof body.error === "string") return body.error;
  if (isObject(body.error) && nonEmptyString(body.error.message)) return body.error.message;
  return nonEmptyString(body.message) ? body.message : null;
}

/** Seconds or an HTTP date, capped; unparseable → a short default. */
function retryAfterMs(header: string | null, now = Date.now()): number {
  if (!header) return DEFAULT_RETRY_AFTER_MS;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.min(Math.max(date - now, 0), MAX_RETRY_AFTER_MS);
  return DEFAULT_RETRY_AFTER_MS;
}

type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";

/** An `AbortSignal.timeout` deadline ran out (fetch and body reads reject with its `TimeoutError`). */
const isTimeout = (err: unknown) => err instanceof Error && err.name === "TimeoutError";

/** No usable answer arrived: the request may still have reached Composio and run. */
function noAnswer(err: unknown): ComposioError {
  if (isTimeout(err)) return new ComposioError("Composio request timed out", 0, REQUEST_TIMEOUT_CODE);
  return new ComposioError(
    `Composio request failed: ${err instanceof Error ? err.name : "unknown"}`,
    0,
    "request_failed",
  );
}

/**
 * The body's bytes, read in chunks and abandoned once they pass `maxBytes`
 * (null). A declared length over the cap is refused before reading.
 */
export async function readCappedBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function readCappedText(response: Response, maxBytes: number): Promise<string | null> {
  const bytes = await readCappedBytes(response, maxBytes);
  return bytes === null ? null : new TextDecoder().decode(bytes);
}

export interface ComposioTransport {
  /**
   * One call to `/api/v3.1<path>`, parsed as JSON. A 429 on a GET is retried
   * once after `Retry-After`; nothing else is retried here. Never echoes the
   * body into an error: link, account and tool bodies carry user data.
   * `signal` is the caller's own deadline in place of the default 15 s one
   * (an agent's app call runs the app itself and gets longer); running out of
   * either is a `REQUEST_TIMEOUT_CODE` error.
   */
  request(
    method: HttpMethod,
    path: string,
    body?: unknown,
    options?: { allowEmpty?: boolean; maxBytes?: number; signal?: AbortSignal },
  ): Promise<unknown>;
}

export function createComposioTransport(options: ComposioClientOptions): ComposioTransport {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const base = options.baseUrl.replace(/\/+$/, "");

  async function send(method: HttpMethod, path: string, body: unknown, signal: AbortSignal | undefined) {
    try {
      return await fetchImpl(`${base}${API_PREFIX}${path}`, {
        method,
        headers: {
          "x-api-key": options.apiKey,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw noAnswer(err);
    }
  }

  return {
    async request(method, path, body, { allowEmpty = false, maxBytes = COMPOSIO_RESPONSE_MAX_BYTES, signal } = {}) {
      let response = await send(method, path, body, signal);
      if (response.status === 429 && method === "GET") {
        await response.body?.cancel();
        await sleep(retryAfterMs(response.headers.get("retry-after")));
        response = await send(method, path, body, signal);
      }
      const capped = await readCappedText(response, maxBytes).catch((err) => {
        // A deadline that ran out mid-body is a timeout, not an empty answer.
        if (isTimeout(err)) throw noAnswer(err);
        return "";
      });
      if (capped === null && response.ok) {
        // Never retried: a POST that answered this much may already have acted.
        throw new ComposioError(
          `Composio ${method} ${path.split("?")[0]} answered with more than ${maxBytes} bytes`,
          response.status,
          RESPONSE_TOO_LARGE_CODE,
        );
      }
      const text = capped ?? "";
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          if (response.ok) throw malformed("response body");
        }
      }
      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        throw new ComposioError(
          `Composio ${method} ${path.split("?")[0]} failed with ${response.status}`,
          response.status,
          errorCode(parsed, response.status),
          retryable ? retryAfterMs(response.headers.get("retry-after")) : null,
          errorDetail(parsed),
        );
      }
      if (!text && !allowEmpty) throw malformed("empty response");
      return parsed;
    },
  };
}

export function createComposioClient(options: ComposioClientOptions): ComposioClient {
  const { request } = createComposioTransport(options);

  const accountPath = (id: string) => `/connected_accounts/${encodeURIComponent(id)}`;

  return {
    /** The catalog in Composio's usage order; with `includeDeprecated`, retired toolkits too. */
    async listToolkits(cursor, options) {
      const query = new URLSearchParams({ limit: "1000", sort_by: "usage" });
      if (options.includeDeprecated) query.set("include_deprecated", "true");
      if (cursor) query.set("cursor", cursor);
      return parseToolkitPage(
        await request("GET", `/toolkits?${query}`, undefined, { maxBytes: TOOLKIT_PAGE_MAX_BYTES }),
      );
    },

    async listAuthConfigs(toolkitSlug, cursor) {
      const query = new URLSearchParams({ toolkit_slug: toolkitSlug });
      if (cursor) query.set("cursor", cursor);
      return parseAuthConfigPage(await request("GET", `/auth_configs?${query}`));
    },

    async createAuthConfig(toolkitSlug, req) {
      const authConfig =
        req.type === "use_composio_managed_auth"
          ? { type: req.type }
          : { type: req.type, auth_scheme: req.authScheme, credentials: {} };
      return parseCreatedAuthConfig(
        await request("POST", "/auth_configs", { toolkit: { slug: toolkitSlug }, auth_config: authConfig }),
      );
    },

    async createConnectLink(input) {
      return parseConnectLink(
        await request("POST", "/connected_accounts/link", {
          auth_config_id: input.authConfigId,
          user_id: input.userId,
          callback_url: input.callbackUrl,
        }),
      );
    },

    async getConnectedAccount(id) {
      return parseConnectedAccount(await request("GET", accountPath(id)));
    },

    async listConnectedAccountIds(userId, cursor) {
      const query = new URLSearchParams({ user_ids: userId, limit: "100" });
      if (cursor) query.set("cursor", cursor);
      return parseConnectedAccountIdPage(await request("GET", `/connected_accounts?${query}`), userId);
    },

    async revokeConnectedAccount(id) {
      await request("POST", `${accountPath(id)}/revoke`, {}, { allowEmpty: true });
    },

    async deleteConnectedAccount(id) {
      await request("DELETE", accountPath(id), undefined, { allowEmpty: true });
    },

    async listImportantTools(toolkitSlug) {
      return parseDetailItems(await request("GET", detailPath(toolkitSlug, "tools")), toolkitSlug, "tool list");
    },

    async listTriggerTypes(toolkitSlug) {
      return parseDetailItems(
        await request("GET", detailPath(toolkitSlug, "triggers_types")),
        toolkitSlug,
        "trigger type list",
      );
    },
  };
}
