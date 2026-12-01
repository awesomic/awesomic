/**
 * Pure helpers for interpreting an MCP server version's `secret_schema`.
 *
 * `secret_schema` (migration 103) is a JSON object keyed by secret name:
 *   { "API_KEY": { "required": true, "header": "Authorization", "prefix": "Bearer " },
 *     "oauth":   { "required": true, "type": "oauth" } }
 *
 * Two layers consume it, so the interpretation lives in one place:
 *  - the API install lifecycle (which required secrets are still missing →
 *    `needs_config` vs `configured`), and
 *  - the agent runtime (turn an installation's decrypted secrets into HTTP
 *    auth headers for a direct `streamable_http` MCP server).
 *
 * OAuth fields are deliberately NOT header-injectable: they need a token
 * exchange that only the (not-yet-built) Awesomic Studio gateway can perform, so any
 * server whose schema declares one is routed to the gateway path instead.
 */

export interface McpSecretFieldDef {
  required?: boolean;
  type?: string;
  /** Target HTTP header for header-auth tools. Default: `Authorization`. */
  header?: string;
  /** String prepended to the value. Default: `Bearer ` for Authorization, else ``. */
  prefix?: string;
}

export function normalizeSecretSchema(raw: unknown): Record<string, McpSecretFieldDef> {
  const value = typeof raw === "string" ? safeParse(raw) : raw;
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, McpSecretFieldDef> = {};
  for (const [key, def] of Object.entries(value as Record<string, unknown>)) {
    out[key] = def && typeof def === "object" && !Array.isArray(def) ? (def as McpSecretFieldDef) : {};
  }
  return out;
}

/** OAuth secrets need the gateway, never a plain header. */
export function isOAuthSecretField(key: string, def: McpSecretFieldDef): boolean {
  return key.toLowerCase() === "oauth" || def.type === "oauth";
}

/**
 * The key a custom OAuth app declares for each person's own sign-in: its value is
 * resolved per person when the app is used, never stored as an installation secret.
 */
export const CUSTOM_MCP_USER_OAUTH_SECRET_KEY = "user_oauth_token";

/** Whether a server signs in per person (a custom OAuth app) rather than with one shared key. */
export function hasPerPersonOAuth(raw: unknown): boolean {
  return Object.hasOwn(normalizeSecretSchema(raw), CUSTOM_MCP_USER_OAUTH_SECRET_KEY);
}

export function hasOAuthSecretSchema(raw: unknown): boolean {
  return Object.entries(normalizeSecretSchema(raw)).some(([key, def]) => isOAuthSecretField(key, def));
}

/** Keys the user must supply before the tool can be enabled. */
export function requiredSecretKeys(raw: unknown): string[] {
  return Object.entries(normalizeSecretSchema(raw))
    .filter(([, def]) => def.required === true)
    .map(([key]) => key);
}

// RFC 7230 header field-name token. A schema-supplied `header` that is not a
// valid token is rejected rather than written, so it can never carry a CRLF.
const HEADER_NAME_TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/**
 * Build HTTP auth headers from decrypted secret values, honoring optional
 * per-field `header`/`prefix` overrides. OAuth fields and absent values are
 * skipped, so the result is empty unless at least one header-auth secret is set.
 *
 * Defence-in-depth against header injection: the secret value is user-supplied
 * (PUT secret) and the header/prefix come from `secret_schema`, so CR/LF is
 * stripped from the composed value and non-token header names are dropped.
 */
export function buildMcpAuthHeaders(raw: unknown, secrets: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, def] of Object.entries(normalizeSecretSchema(raw))) {
    if (isOAuthSecretField(key, def)) continue;
    const value = secrets[key];
    if (typeof value !== "string" || value.length === 0) continue;
    const header = typeof def.header === "string" && def.header.trim().length > 0 ? def.header.trim() : "Authorization";
    if (!HEADER_NAME_TOKEN.test(header)) continue;
    const prefix =
      typeof def.prefix === "string" ? def.prefix : header.toLowerCase() === "authorization" ? "Bearer " : "";
    const composed = `${prefix}${value}`.replace(/[\r\n]/g, "");
    headers[header] = composed;
  }
  return headers;
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
