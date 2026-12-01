/**
 * Everything the connection partner returns that an agent reads — tool names,
 * descriptions, input schemas, run results — passes through here first, on
 * the host, before `encodeUntrustedJson`. Two jobs:
 *
 * 1. People and agents never see the partner. Its name in any string becomes
 *    "the integration"; object keys naming it and the partner's own schema
 *    annotations are dropped; a link to a file the partner hosts is replaced
 *    with a note (Studio does not proxy those files, and the link is a
 *    temporary credential to the person's data on the partner's storage).
 * 2. Nothing the agent reads is unbounded. A tool name and description are
 *    capped, and an input schema over 16 KB is shortened to what a call needs.
 *
 * Results keep their size limit in `apps-service.ts` (`wrapAppResult`); this
 * module only rewrites content and runs before that cut.
 */
import { redactUrlSecretsInText } from "@/shared/redact-url-secrets.ts";

/** The partner's name, as it may appear in any text it returns. */
export const PARTNER_NAME_PATTERN = /composio/i;
const PARTNER_NAME_GLOBAL = /composio/gi;
const NEUTRAL_PARTNER_TERM = "the integration";
const NEUTRAL_ERROR_PARTNER_TERM = "the app provider";
const APP_ERROR_MAX_CHARS = 300;
const SAFE_ERROR_SLUG = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const PROVIDER_ERROR_PREFIX = /^(ToolRouterV\d+_[A-Za-z]+):\s*/;
const PRIVATE_PROVIDER_ID = /\b(?:ca|trs|studio_user)_[A-Za-z0-9_-]{8,}\b/gi;
const LABELED_SECRET =
  /["']?\b(api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret[_ -]?token|token|secret|password|authorization|user[_ -]?id|auth[_ -]?config[_ -]?id)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;"'}]+)/gi;
const AUTH_SECRET = /\b((?:Bearer|Basic)\s+)[^\s,;]+/gi;
const KNOWN_TOKEN_FORM = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[opusr]_[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9_-]{8,})\b/g;

/** A slug is a trusted field: it must look like a code, not carry the partner's name, a credential or a private id. */
function isSafeSlug(slug: string): boolean {
  return (
    SAFE_ERROR_SLUG.test(slug) &&
    !PARTNER_NAME_PATTERN.test(slug) &&
    !/(?:sk-|gh[opusr]_|xox[baprs]-)/i.test(slug) &&
    !/(?:^|[_.-])(?:ca|trs|studio_user)_[A-Za-z0-9-]{8,}/i.test(slug)
  );
}

export interface AgentBoundAppError {
  slug: string;
  message: string | null;
}

export function appActionRefusedMessage(appName: string): string {
  return `${appName} refused the request, so nothing was done. Do not repeat the same call; tell the user what failed.`;
}

export function appReturnedErrorMessage(appName: string): string {
  return `${appName} returned an error.`;
}

export function appFailureResult(
  app: { slug: string; name: string },
  structuredSlug: string,
  detail: string | null | undefined,
  blocked = false,
): {
  providerError: AgentBoundAppError;
  value: { status: "failed"; app: string; error_slug: string; note?: string; untrusted_app_content: { error: string } };
} {
  const providerError = agentBoundAppError(structuredSlug, detail) ?? { slug: structuredSlug, message: null };
  return {
    providerError,
    value: {
      status: "failed",
      app: app.slug,
      error_slug: providerError.slug,
      ...(blocked
        ? {
            note: appActionRefusedMessage(app.name),
          }
        : {}),
      untrusted_app_content: { error: providerError.message ?? appReturnedErrorMessage(app.name) },
    },
  };
}

export const PARTNER_FILE_LINK_REMOVED =
  "[file link removed: this file is not available to agents. Ask the user to open it in the app.]";

export const APPS_TOOL_NAME_MAX_CHARS = 120;
export const APPS_TOOL_DESCRIPTION_MAX_CHARS = 400;
export const APPS_TOOL_SCHEMA_MAX_BYTES = 16 * 1024;
export const APPS_SCHEMA_SHORTENED_NOTE =
  "This input schema was too large and was shortened to parameter names, types and short descriptions. Send only the parameters you need.";

/**
 * Schema annotations the partner adds for its own runtime (file upload and
 * download plumbing, display labels). They describe its storage, not the app.
 */
const PARTNER_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  "file_uploadable",
  "file_downloadable",
  "human_parameter_name",
  "human_parameter_description",
]);

/** Keys whose value locates a file in the partner's storage, whatever its host looks like. */
const PARTNER_FILE_KEYS: ReadonlySet<string> = new Set(["s3url", "s3key", "s3_url", "s3_key"]);

/** Deeper than this, app content is cut: a result nested this far is not useful and recursion must stay bounded. */
const MAX_DEPTH = 48;
const TOO_DEEP = "[nested too deep]";

/** http(s) links inside a string; trailing punctuation stays outside the link. */
const URL_IN_TEXT = /\bhttps?:\/\/[^\s"'<>()[\]{}]+[^\s"'<>()[\]{}.,;:!?]/gi;

/** A link that names the partner anywhere (host, bucket, path, signed query) points at its storage. */
function isPartnerHostedLink(link: string): boolean {
  return PARTNER_NAME_PATTERN.test(link);
}

/** One string as an agent may read it: partner-hosted links removed, the partner's name neutral. */
export function sanitizePartnerText(text: string): string {
  return text
    .replace(URL_IN_TEXT, (link) => (isPartnerHostedLink(link) ? PARTNER_FILE_LINK_REMOVED : link))
    .replace(PARTNER_NAME_GLOBAL, NEUTRAL_PARTNER_TERM);
}

/** A provider failure safe for agent output and diagnostics. The message remains explicitly untrusted at its caller. */
export function agentBoundAppError(slug: string, message: string | null | undefined): AgentBoundAppError | null {
  const safeSlug = isSafeSlug(slug) ? slug : "provider_error";
  const raw = sanitizePartnerText((message ?? "").trimStart());
  const prefix =
    ["execution_failed", "execution_blocked"].includes(slug) || /^http_\d+$/.test(slug)
      ? raw.match(PROVIDER_ERROR_PREFIX)
      : null;
  const lifted = prefix?.[1] && isSafeSlug(prefix[1]) ? prefix : null;
  const resolvedSlug = lifted?.[1] ?? safeSlug;
  const detail = lifted ? raw.slice(lifted[0].length) : raw;
  const clean = redactUrlSecretsInText(detail)
    .replace(/the integration/gi, NEUTRAL_ERROR_PARTNER_TERM)
    .replace(AUTH_SECRET, "$1[redacted]")
    .replace(LABELED_SECRET, (_whole, label: string) => `${label}=[redacted]`)
    .replace(KNOWN_TOKEN_FORM, "[redacted]")
    .replace(PRIVATE_PROVIDER_ID, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return {
    slug: resolvedSlug,
    message: clean
      ? clean.length > APP_ERROR_MAX_CHARS
        ? `${clean.slice(0, APP_ERROR_MAX_CHARS - 1)}…`
        : clean
      : null,
  };
}

function sanitizeValue(value: unknown, depth: number, dropSchemaKeys: boolean): unknown {
  if (typeof value === "string") return sanitizePartnerText(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return TOO_DEEP;
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1, dropSchemaKeys));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (PARTNER_NAME_PATTERN.test(key)) continue;
    if (dropSchemaKeys && PARTNER_SCHEMA_KEYS.has(key)) continue;
    if (!dropSchemaKeys && PARTNER_FILE_KEYS.has(key.toLowerCase()) && typeof item === "string") {
      out[key] = PARTNER_FILE_LINK_REMOVED;
      continue;
    }
    out[key] = sanitizeValue(item, depth + 1, dropSchemaKeys);
  }
  // A required parameter whose property was dropped is no longer asked for.
  if (dropSchemaKeys && Array.isArray(out.required)) {
    const properties = out.properties;
    out.required = out.required.filter(
      (name) =>
        typeof name === "string" &&
        !PARTNER_NAME_PATTERN.test(name) &&
        (typeof properties !== "object" || properties === null || name in properties),
    );
  }
  return out;
}

/** App data (a tool's result) as an agent may read it. */
export function sanitizePartnerContent(value: unknown): unknown {
  return sanitizeValue(value, 0, false);
}

/** A capped, sanitized single line of partner text (a tool's name or description). */
export function agentToolText(text: string, maxChars: number): string {
  const clean = sanitizePartnerText(text).replace(/\s+/g, " ").trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");

function shortProperty(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const property = raw as Record<string, unknown>;
  const short: Record<string, unknown> = {};
  if (typeof property.type === "string" || Array.isArray(property.type)) short.type = property.type;
  if (typeof property.description === "string") short.description = agentToolText(property.description, 160);
  if (Array.isArray(property.enum)) short.enum = property.enum.slice(0, 20);
  return short;
}

/**
 * A tool's input schema as an agent may read it: sanitized, and at most
 * `APPS_TOOL_SCHEMA_MAX_BYTES`. An oversized schema is shortened to its
 * top-level parameters (type, short description, enum), then — if still too
 * large — to as many parameter names and types as fit, required ones first.
 */
export function agentToolSchema(raw: unknown): { schema: Record<string, unknown>; shortened: boolean } {
  const clean = sanitizeValue(raw, 0, true);
  const schema =
    typeof clean === "object" && clean !== null && !Array.isArray(clean) ? (clean as Record<string, unknown>) : {};
  if (jsonBytes(schema) <= APPS_TOOL_SCHEMA_MAX_BYTES) return { schema, shortened: false };

  const properties =
    typeof schema.properties === "object" && schema.properties !== null && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : {};
  const required = Array.isArray(schema.required)
    ? schema.required.filter((name): name is string => typeof name === "string" && name in properties)
    : [];
  // Parameter names stay exact: a shortened name would no longer match `required`
  // or the call the agent builds. Size is bounded by dropping parameters below.
  const names = [...new Set([...required, ...Object.keys(properties)])];
  const build = (entries: Array<[string, Record<string, unknown>]>) => ({
    type: "object",
    properties: Object.fromEntries(entries),
    required: required.filter((name) => entries.some(([key]) => key === name)),
  });

  const described = build(names.map((name) => [name, shortProperty(properties[name])]));
  if (jsonBytes(described) <= APPS_TOOL_SCHEMA_MAX_BYTES) return { schema: described, shortened: true };

  const kept: Array<[string, Record<string, unknown>]> = [];
  for (const name of names) {
    const { type } = shortProperty(properties[name]);
    const entry: [string, Record<string, unknown>] = [name, type === undefined ? {} : { type }];
    if (jsonBytes(build([...kept, entry])) > APPS_TOOL_SCHEMA_MAX_BYTES) break;
    kept.push(entry);
  }
  return { schema: build(kept), shortened: true };
}
