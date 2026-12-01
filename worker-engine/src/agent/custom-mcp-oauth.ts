import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  AuthorizationServerMetadata,
  OAuthProtectedResourceMetadata,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpQueryable } from "@/api/routes/mcp-installation-ops.ts";
import { decryptTeamSecret } from "@/secrets/team-secrets.ts";
import { validateRemoteMcpUrl } from "@/security/egress-policy.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { createPinnedPublicFetch, type PinnedPublicFetchDeps } from "./pinned-public-fetch.ts";

export const UNSUPPORTED = "This app doesn't support automatic sign-in yet — add it with an API key instead.";

export class CustomMcpOAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CustomMcpOAuthError";
  }
}

export type CustomMcpOAuthMetadata = AuthorizationServerMetadata & {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  revocation_endpoint?: string;
  resource: string;
};
export interface OAuthNetwork {
  fetch?: FetchLike;
  lookup?: PinnedPublicFetchDeps["lookup"];
}
export interface CustomMcpUserOAuthProjection {
  issuer_host: string;
  resource_host: string;
  state: "needs_sign_in" | "signed_in" | "unavailable";
}
interface ProjectionRow {
  oauth_issuer?: string | null;
  oauth_resource?: string | null;
  oauth_signed_in?: boolean | null;
  oauth_access_expires_at?: Date | string | null;
  oauth_refreshable?: boolean | null;
  oauth_unavailable?: boolean | null;
}

/** A bearer is refreshed when it expires within this window, so a turn never starts on a dying token. */
const REFRESH_AHEAD_MS = 60_000;

/** Whether an access token is expired or expires within the refresh window; a token without an expiry never does. */
export function customMcpAccessExpiresSoon(accessExpiresAt: Date | string | null, now = Date.now()): boolean {
  if (accessExpiresAt === null) return false;
  return new Date(accessExpiresAt).getTime() < now + REFRESH_AHEAD_MS;
}

/**
 * Whether a person's grant can still reach a turn: its access token is not about to
 * expire, or a refresh token can renew it. The turn-start reader skips any other grant,
 * so it must not read as signed in either.
 */
function customMcpGrantUsable(grant: { accessExpiresAt: Date | string | null; refreshable: boolean }): boolean {
  return grant.refreshable || !customMcpAccessExpiresSoon(grant.accessExpiresAt);
}
interface AppUrlConfig {
  publicAppUrl?: string;
  appsConnectOrigin?: string | null;
}
/** Discovery and DCR done, nothing written yet: what the create transaction stores. */
export interface PreparedCustomMcpOAuthRegistration {
  metadata: CustomMcpOAuthMetadata;
  clientId: string;
  redirectUri: string;
}

function unsupported(): never {
  throw new CustomMcpOAuthError(UNSUPPORTED);
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) unsupported();
  return value as Record<string, unknown>;
}
function stringArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : null;
}
/**
 * An authorization-server identifier is kept exactly as served (RFC 8414 §3.3:
 * the metadata `issuer` must be identical to the identifier the resource named,
 * and RFC 9207's `iss` echoes that same string). Only its shape is checked here;
 * no normalisation, so `https://x` and `https://x/` are two different servers.
 */
function assertIssuerShape(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    unsupported();
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) unsupported();
  if (!validateRemoteMcpUrl(url.toString()).ok) unsupported();
}
function sameIssuerEndpoint(value: unknown, issuer: string): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (
      validateRemoteMcpUrl(url.toString()).ok &&
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.origin === new URL(issuer).origin
    );
  } catch {
    return false;
  }
}

function validateMetadata(input: unknown, resource: string, authorizationServer: string): CustomMcpOAuthMetadata {
  const value = record(input);
  if (typeof value.issuer !== "string") unsupported();
  const issuer = value.issuer;
  assertIssuerShape(issuer);
  if (issuer !== authorizationServer) unsupported();
  if (!stringArray(value.code_challenge_methods_supported)?.includes("S256")) unsupported();
  const authMethods = value.token_endpoint_auth_methods_supported;
  if (authMethods !== undefined && !stringArray(authMethods)?.includes("none")) unsupported();
  if (
    !sameIssuerEndpoint(value.authorization_endpoint, issuer) ||
    !sameIssuerEndpoint(value.token_endpoint, issuer) ||
    !sameIssuerEndpoint(value.registration_endpoint, issuer) ||
    (value.revocation_endpoint !== undefined && !sameIssuerEndpoint(value.revocation_endpoint, issuer))
  )
    unsupported();
  return {
    ...(value as AuthorizationServerMetadata),
    issuer,
    authorization_endpoint: value.authorization_endpoint,
    token_endpoint: value.token_endpoint,
    registration_endpoint: value.registration_endpoint,
    ...(typeof value.revocation_endpoint === "string" ? { revocation_endpoint: value.revocation_endpoint } : {}),
    resource,
  };
}

function validateProtectedResource(input: unknown, endpoint: string): OAuthProtectedResourceMetadata {
  const value = record(input);
  if (
    typeof value.resource !== "string" ||
    !checkResourceAllowed({ requestedResource: endpoint, configuredResource: value.resource })
  )
    unsupported();
  const servers = stringArray(value.authorization_servers);
  if (!servers?.length) unsupported();
  for (const server of servers) assertIssuerShape(server);
  return value as OAuthProtectedResourceMetadata;
}
function deadlineFetch(fetchFn: FetchLike, signal: AbortSignal): FetchLike {
  return (input, init = {}) =>
    fetchFn(input, { ...init, signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal });
}

/**
 * RFC 9728 §5.1: the metadata URL the server named in its own 401 comes first; the
 * well-known locations stay the fallback when it is absent, not public, or unusable.
 * Either answer is bound to this endpoint by `validateProtectedResource`.
 */
async function discoverProtectedResource(endpoint: string, advertised: string | null, fetchFn: FetchLike) {
  if (advertised && validateRemoteMcpUrl(advertised).ok) {
    try {
      return await discoverOAuthProtectedResourceMetadata(endpoint, { resourceMetadataUrl: advertised }, fetchFn);
    } catch {
      // Fall through to the well-known locations.
    }
  }
  return discoverOAuthProtectedResourceMetadata(endpoint, {}, fetchFn);
}

async function discover(
  endpoint: string,
  network: OAuthNetwork,
  timeoutMs: number,
  advertisedMetadataUrl: string | null,
): Promise<CustomMcpOAuthMetadata> {
  if (!validateRemoteMcpUrl(endpoint).ok) unsupported();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("OAuth discovery timed out")), timeoutMs);
  const fetchFn = deadlineFetch(createPinnedPublicFetch(network), controller.signal);
  try {
    const prm = validateProtectedResource(
      await discoverProtectedResource(endpoint, advertisedMetadataUrl, fetchFn),
      endpoint,
    );
    const authorizationServer = prm.authorization_servers?.[0];
    if (!authorizationServer) unsupported();
    const metadata = await discoverAuthorizationServerMetadata(authorizationServer, { fetchFn });
    if (!metadata) unsupported();
    controller.signal.throwIfAborted();
    return validateMetadata(metadata, prm.resource, authorizationServer);
  } catch (error) {
    if (error instanceof CustomMcpOAuthError) throw error;
    if (controller.signal.aborted) throw new CustomMcpOAuthError("OAuth discovery timed out");
    unsupported();
  } finally {
    clearTimeout(timer);
  }
}

function redirectUri(config: AppUrlConfig): string {
  const origin = config.appsConnectOrigin ?? config.publicAppUrl;
  if (!origin) throw new CustomMcpOAuthError("PUBLIC_APP_URL is not configured");
  return `${origin.replace(/\/+$/, "")}/api/apps/connections/callback`;
}
function clientMetadata(config: AppUrlConfig) {
  if (!config.publicAppUrl) throw new CustomMcpOAuthError("PUBLIC_APP_URL is not configured");
  return {
    client_name: "Awesomic Studio",
    client_uri: config.publicAppUrl,
    redirect_uris: [redirectUri(config)],
    token_endpoint_auth_method: "none" as const,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
}

/**
 * Everything that talks to the network for a new OAuth app — discovery (one 20 s
 * deadline) and public-client registration — so the caller can run it before
 * opening its transaction and hold no database client while a stranger's server answers.
 */
export async function prepareCustomMcpOAuthRegistration(
  endpoint: string,
  network: OAuthNetwork = {},
  config: AppUrlConfig = loadConfigSafe(),
  timeoutMs = 20_000,
  /** The metadata URL the server's sign-in challenge named, when it named one. */
  advertisedMetadataUrl: string | null = null,
): Promise<PreparedCustomMcpOAuthRegistration> {
  const metadata = await discover(endpoint, network, timeoutMs, advertisedMetadataUrl);
  const registration = await registerClient(metadata.issuer, {
    metadata,
    clientMetadata: clientMetadata(config),
    fetchFn: createPinnedPublicFetch(network),
  });
  if (typeof registration.client_id !== "string" || !registration.client_id || registration.client_secret !== undefined)
    unsupported();
  return { metadata, clientId: registration.client_id, redirectUri: redirectUri(config) };
}

/**
 * The only writer of `mcp_custom_oauth_clients`; a fresh `registration_id` versions
 * every row. Returns false when the installation already holds a registration (a
 * concurrent first edit won), so the caller can report it instead of failing.
 */
export async function insertCustomMcpOAuthRegistration(
  queryable: McpQueryable,
  installationId: string,
  prepared: PreparedCustomMcpOAuthRegistration,
): Promise<boolean> {
  const { metadata } = prepared;
  const result = await queryable.query(
    `INSERT INTO mcp_custom_oauth_clients (installation_id, registration_id, issuer, authorization_endpoint, token_endpoint, registration_endpoint, revocation_endpoint, resource, client_id, redirect_uri)
     VALUES ($1, gen_random_uuid(), $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (installation_id) DO NOTHING`,
    [
      installationId,
      metadata.issuer,
      metadata.authorization_endpoint,
      metadata.token_endpoint,
      metadata.registration_endpoint,
      metadata.revocation_endpoint ?? null,
      metadata.resource,
      prepared.clientId,
      prepared.redirectUri,
    ],
  );
  return (result.rowCount ?? 0) > 0;
}

export function startCustomMcpAuthorization(
  metadata: CustomMcpOAuthMetadata,
  clientId: string,
  redirectUrl: string,
  state: string,
) {
  return startAuthorization(metadata.issuer, {
    metadata,
    clientInformation: { client_id: clientId, token_endpoint_auth_method: "none" },
    redirectUrl,
    state,
    resource: metadata.resource,
  });
}
export function exchangeCustomMcpCode(
  metadata: CustomMcpOAuthMetadata,
  clientId: string,
  redirectUrl: string,
  code: string,
  verifier: string,
  network: OAuthNetwork = {},
) {
  return exchangeAuthorization(metadata.issuer, {
    metadata,
    clientInformation: { client_id: clientId, token_endpoint_auth_method: "none" },
    authorizationCode: code,
    codeVerifier: verifier,
    redirectUri: redirectUrl,
    resource: metadata.resource,
    fetchFn: createPinnedPublicFetch(network),
  });
}
export function refreshCustomMcpToken(
  metadata: CustomMcpOAuthMetadata,
  clientId: string,
  refreshToken: string,
  network: OAuthNetwork = {},
) {
  return refreshAuthorization(metadata.issuer, {
    metadata,
    clientInformation: { client_id: clientId, token_endpoint_auth_method: "none" },
    refreshToken,
    resource: metadata.resource,
    fetchFn: createPinnedPublicFetch(network),
  });
}
/** RFC 7009: the provider answers 200 once the token is revoked (or unknown); anything else did not revoke it. */
async function revokeToken(revocationEndpoint: string, clientId: string, token: string, network: OAuthNetwork) {
  const response = await createPinnedPublicFetch(network)(revocationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token, client_id: clientId }),
  });
  if (!response.ok) throw new Error(`revocation endpoint answered ${response.status}`);
}

/** One person's grant on one custom app, with what RFC 7009 needs to end it at the provider. */
export interface RevocableCustomMcpGrant {
  id: string;
  installation_id: string;
  user_id: string;
  access_ciphertext: string;
  refresh_ciphertext: string | null;
  revocation_endpoint: string | null;
  client_id: string;
  issuer: string;
  token_endpoint: string;
  resource: string;
}

export type RevocableGrantScope =
  /** Every person's grant on the app being removed. */
  | { kind: "server"; serverId: string }
  /** One departing member's grants on every app of the team. */
  | { kind: "member"; teamId: string; userId: string }
  /** Everything a person being deleted ever signed in to. */
  | { kind: "user"; userId: string }
  /** The grants on the apps of a person's own personal workspace, which account deletion removes at confirm. */
  | { kind: "personal"; userId: string };

/**
 * Read the grants a cleanup is about to delete locally, so they can be revoked
 * at the provider after the transaction commits. Read before the delete: the
 * token rows cascade with their installation or user.
 */
export async function loadRevocableCustomMcpGrants(
  queryable: McpQueryable,
  scope: RevocableGrantScope,
): Promise<RevocableCustomMcpGrant[]> {
  const predicate =
    scope.kind === "server"
      ? { sql: "mi.server_id = $1", params: [scope.serverId] }
      : scope.kind === "member"
        ? { sql: "mi.team_id = $1 AND t.user_id = $2", params: [scope.teamId, scope.userId] }
        : scope.kind === "personal"
          ? {
              sql: "mi.team_id IN (SELECT team.id FROM teams team WHERE team.slug = 'personal-' || $1::text)",
              params: [scope.userId],
            }
          : { sql: "t.user_id = $1", params: [scope.userId] };
  const result = await queryable.query<RevocableCustomMcpGrant>(
    `SELECT t.id::text, t.installation_id::text, t.user_id::text, t.access_ciphertext, t.refresh_ciphertext,
            c.revocation_endpoint, c.client_id, c.issuer, c.token_endpoint, c.resource
       FROM mcp_user_oauth_tokens t
       JOIN mcp_installations mi ON mi.id = t.installation_id
       JOIN mcp_custom_oauth_clients c ON c.registration_id = t.registration_id
      WHERE ${predicate.sql}
      ORDER BY t.id`,
    predicate.params,
  );
  return result.rows;
}

/**
 * Account deletion removes the personal workspace's installations the moment it
 * is confirmed, which cascades those grants away before any effect can run. The
 * grants are copied onto the operation's effect manifest in that same transaction,
 * so the durable effect runner still has every record to revoke from.
 */
export async function stashCustomMcpGrants(client: McpQueryable, operationId: string, userId: string): Promise<void> {
  const grants = await loadRevocableCustomMcpGrants(client, { kind: "personal", userId });
  if (grants.length === 0) return;
  await client.query(
    `UPDATE account_deletion_operations
        SET effect_manifest = COALESCE(effect_manifest, '{}'::jsonb) || jsonb_build_object('mcp_user_oauth_grants', $2::jsonb)
      WHERE id = $1`,
    [operationId, JSON.stringify(grants)],
  );
}

/** The grants an account deletion still has to revoke: the stashed personal ones plus whatever rows survive. */
export async function revocableGrantsForDeletion(
  pool: McpQueryable,
  userId: string,
  stashed: readonly RevocableCustomMcpGrant[] = [],
): Promise<RevocableCustomMcpGrant[]> {
  const byId = new Map(stashed.map((grant) => [grant.id, grant]));
  for (const grant of await loadRevocableCustomMcpGrants(pool, { kind: "user", userId })) byId.set(grant.id, grant);
  return [...byId.values()];
}

/**
 * Best-effort RFC 7009 revocation of a grant's refresh and access token, only
 * where the provider published a revocation endpoint. Never throws and never
 * logs token material: the local row is already gone, so a provider that cannot
 * be reached only leaves a grant the person can revoke there.
 */
export async function revokeCustomMcpGrant(
  grant: RevocableCustomMcpGrant,
  network: OAuthNetwork = {},
  decrypt: (ciphertext: string) => string = decryptTeamSecret,
): Promise<void> {
  if (!grant.revocation_endpoint) return;
  // Each token on its own: a refresh-token revoke the provider drops must not skip the access token.
  for (const [kind, ciphertext] of [
    ["refresh", grant.refresh_ciphertext],
    ["access", grant.access_ciphertext],
  ] as const) {
    if (!ciphertext) continue;
    try {
      await revokeToken(grant.revocation_endpoint, grant.client_id, decrypt(ciphertext), network);
    } catch (error) {
      console.warn("custom MCP grant token could not be revoked at its provider", {
        installation_id: grant.installation_id,
        issuer_host: new URL(grant.issuer).hostname,
        token: kind,
        error: error instanceof Error ? error.message : "unknown",
      });
    }
  }
}
export async function revokeCustomMcpGrants(
  grants: readonly RevocableCustomMcpGrant[],
  network: OAuthNetwork = {},
  decrypt: (ciphertext: string) => string = decryptTeamSecret,
): Promise<void> {
  for (const grant of grants) await revokeCustomMcpGrant(grant, network, decrypt);
}
/**
 * When a token the provider just issued expires. RFC 6749 only recommends
 * `expires_in`, so a missing (or malformed) value means "no lifetime given" and
 * the row stays non-expiring; a lifetime of `0` is a real one — already due —
 * and must never be read as "forever".
 */
export function accessExpiresAt(expiresIn: unknown, now = Date.now()): Date | null {
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn)) return null;
  return new Date(now + expiresIn * 1000);
}
/** RFC 9207: whenever the provider echoes `iss`, it must be the registered issuer, byte for byte. */
export function validateOAuthCallbackIssuer(issuer: string | null | undefined, registrationIssuer: string): void {
  if (issuer !== undefined && issuer !== null && issuer !== registrationIssuer) unsupported();
}
export function projectCustomMcpUserOAuth(row: ProjectionRow): CustomMcpUserOAuthProjection | null {
  if (!row.oauth_issuer || !row.oauth_resource) return null;
  return {
    issuer_host: new URL(row.oauth_issuer).hostname,
    resource_host: new URL(row.oauth_resource).hostname,
    state: row.oauth_unavailable
      ? "unavailable"
      : row.oauth_signed_in &&
          customMcpGrantUsable({
            accessExpiresAt: row.oauth_access_expires_at ?? null,
            refreshable: Boolean(row.oauth_refreshable),
          })
        ? "signed_in"
        : "needs_sign_in",
  };
}
