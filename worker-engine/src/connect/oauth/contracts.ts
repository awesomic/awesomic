import { createHash, timingSafeEqual } from "node:crypto";
import type Redis from "ioredis";
import { isPkceChallenge, isPkceVerifier } from "@/auth/oauth/oauth-core.ts";
import type { PgPool } from "@/db/pool.ts";
import { type ConnectScope, intersectScopes } from "../principal.ts";
import { getPublicOrigin } from "../public-origin.ts";
import { hashConnectToken, mintConnectToken, tokenLast4 } from "../tokens.ts";

const OAUTH_SCOPES = ["read", "chat"] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];
/**
 * What a self-hosted Studio requests when its admin connects it to Awesomic: `instance` registers
 * it and `content:read` pulls Awesomic content. Requested together and alone, so an instance grant
 * never carries or implies `read`/`chat` and reaches no MCP tool.
 */
export const INSTANCE_OAUTH_SCOPES = ["instance", "content:read"] as const;
const REJECTED_PRIVATE_REDIRECT_SCHEMES = new Set([
  "javascript",
  "data",
  "file",
  "vbscript",
  "about",
  "blob",
  "filesystem",
  "ws",
  "wss",
  // Browser launchers open an embedded web URL, which would hide the real destination on the consent page.
  "microsoft-edge",
  "x-safari-http",
  "x-safari-https",
  "googlechrome",
  "googlechromes",
  "firefox",
  "opera-http",
  "opera-https",
  "intent",
  "search-ms",
  "view-source",
]);

/** Parses an OAuth `scope` value (string or list): `read` with optional `chat`, or the instance pair. */
export function parseRequestedScopes(raw: unknown): ConnectScope[] {
  const values: unknown[] = typeof raw === "string" ? raw.split(/\s+/) : Array.isArray(raw) ? raw : [];
  if (values.some((value) => INSTANCE_OAUTH_SCOPES.includes(value as never))) {
    if (values.length !== INSTANCE_OAUTH_SCOPES.length || !INSTANCE_OAUTH_SCOPES.every((s) => values.includes(s)))
      throw new OAuthRequestError("invalid_scope", "instance and content:read are requested together and alone");
    return [...INSTANCE_OAUTH_SCOPES];
  }
  if (!values.includes("read") || values.some((v) => !OAUTH_SCOPES.includes(v as never)))
    throw new OAuthRequestError("invalid_scope", "read scope is required");
  return intersectScopes(values as ConnectScope[], OAUTH_SCOPES);
}

/** Only a team owner connects a Studio to Awesomic: the instance grant registers it for that team. */
export function requireInstanceGrantOwner(scopes: readonly ConnectScope[], teamRole: string | null): void {
  if (scopes.includes("instance") && teamRole !== "owner")
    throw new OAuthRequestError("access_denied", "only a team owner can connect a Studio to Awesomic", 403);
}

export function oauthJson(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

export function oauthCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, Mcp-Protocol-Version");
  headers.delete("Access-Control-Allow-Credentials");
  return new Response(response.body, { status: response.status, headers });
}

export function oauthOptions(): Response {
  return oauthCors(new Response(null, { status: 204 }));
}

export function parseRedirectUri(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash || value.includes("*")) return null;
    if (url.protocol === "https:") {
      if (
        url.hostname === "localhost" ||
        url.hostname === "127.0.0.1" ||
        url.hostname === "[::1]" ||
        /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)
      )
        return null;
      return url;
    }
    if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return url;
    const scheme = url.protocol.slice(0, -1);
    if (
      scheme !== "http" &&
      scheme !== "https" &&
      /^[a-z][a-z0-9+.-]*$/.test(scheme) &&
      !REJECTED_PRIVATE_REDIRECT_SCHEMES.has(scheme) &&
      !scheme.startsWith("ms-") &&
      // Require the app-link shape scheme://host/... so the consent page can name a concrete destination.
      value.startsWith(`${scheme}://`) &&
      url.host !== ""
    ) {
      // Unknown private schemes are safe here because authorization requires PKCE S256, the redirect must
      // exactly match the registered URI, and consent shows the client before any code is issued.
      return url;
    }
    return null;
  } catch {
    return null;
  }
}

export function redirectMatches(registered: string, presented: string): boolean {
  const a = parseRedirectUri(registered);
  const b = parseRedirectUri(presented);
  if (!a || !b) return false;
  if (a.protocol !== b.protocol || a.hostname !== b.hostname || a.pathname !== b.pathname || a.search !== b.search)
    return false;
  const loopback = a.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(a.hostname);
  if (a.protocol !== "http:" && a.protocol !== "https:") return registered === presented;
  return loopback || a.port === b.port;
}

export function pkceS256(verifier: string, challenge: string): boolean {
  if (!isPkceVerifier(verifier) || !isPkceChallenge(challenge)) return false;
  const expected = createHash("sha256").update(verifier).digest("base64url");
  return expected.length === challenge.length && timingSafeEqual(Buffer.from(expected), Buffer.from(challenge));
}

export function metadata(origin = getPublicOrigin()): {
  resource: string;
  authorization_servers: string[];
  scopes_supported: string[];
  bearer_methods_supported: string[];
} {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ["header"],
  };
}

export function authorizationMetadata(origin = getPublicOrigin()) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/connect/oauth/token`,
    registration_endpoint: `${origin}/api/connect/oauth/register`,
    revocation_endpoint: `${origin}/api/connect/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
    // The instance pair is listed so a self-hosted Studio's Connect pre-flight finds it; MCP clients
    // pick scopes from the resource metadata above, which stays `read`/`chat`.
    scopes_supported: [...OAUTH_SCOPES, ...INSTANCE_OAUTH_SCOPES],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
  };
}

export function redirectSetKey(uris: string[]): string {
  return createHash("sha256")
    .update([...uris].sort().join("\n"))
    .digest("hex");
}

export function codeKey(code: string): string {
  return `connect:oauth:code:${hashConnectToken(code)}`;
}
export function replayKey(code: string): string {
  return `connect:oauth:replay:${hashConnectToken(code)}`;
}

export async function boundedForm(req: Request, max = 8192): Promise<URLSearchParams> {
  return new URLSearchParams(await boundedText(req, max));
}

export async function boundedText(req: Request, max = 8192): Promise<string> {
  const length = req.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > max))
    throw new OAuthRequestError("invalid_request", "request body too large", 413);
  const reader = req.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    total += part.value.byteLength;
    if (total > max) throw new OAuthRequestError("invalid_request", "request body too large", 413);
    chunks.push(part.value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export class OAuthRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export async function issueTokenPair(client: Pick<PgPool, "query">, grantId: string) {
  const access = mintConnectToken("access");
  const refresh = mintConnectToken("refresh");
  const accessExpiry = new Date(Date.now() + 3600_000);
  const refreshExpiry = new Date(Date.now() + 30 * 86400_000);
  const inserted = await client.query<{ id: string; kind: "access" | "refresh" }>(
    `INSERT INTO connect_tokens (grant_id, kind, token_hash, last4, expires_at)
     VALUES ($1,'access',$2,$3,$4),($1,'refresh',$5,$6,$7) RETURNING id, kind`,
    [
      grantId,
      hashConnectToken(access),
      tokenLast4(access),
      accessExpiry,
      hashConnectToken(refresh),
      tokenLast4(refresh),
      refreshExpiry,
    ],
  );
  return {
    access,
    refresh,
    accessExpiry,
    refreshExpiry,
    accessId: inserted.rows.find((row) => row.kind === "access")?.id ?? "",
    refreshId: inserted.rows.find((row) => row.kind === "refresh")?.id ?? "",
  };
}

export function tokenResponse(pair: Awaited<ReturnType<typeof issueTokenPair>>, scope = "read chat") {
  return oauthJson({
    access_token: pair.access,
    token_type: "Bearer",
    expires_in: 3600,
    refresh_token: pair.refresh,
    scope,
  });
}

export type OAuthRedis = Pick<Redis, "set" | "getdel" | "get" | "del">;
