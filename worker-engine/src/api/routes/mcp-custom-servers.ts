/**
 * User-authored ("custom") Agent Tool registration.
 *
 * A custom app is an HTTPS MCP endpoint the caller owns, registered at one of
 * three scopes: `user` (just me), `project` (every chat in one project), or
 * `team`. Each scope decides who may create it, how visible the server row is,
 * and which binding the agent turn resolves.
 */

import { createHash, randomBytes } from "node:crypto";
import { promises as dns } from "node:dns";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { CUSTOM_APP_NAME_MAX } from "@/agent/capabilities/suggest-custom-app.ts";
import {
  CustomMcpOAuthError,
  insertCustomMcpOAuthRegistration,
  loadRevocableCustomMcpGrants,
  type PreparedCustomMcpOAuthRegistration,
  prepareCustomMcpOAuthRegistration,
  type RevocableCustomMcpGrant,
  revokeCustomMcpGrants,
  UNSUPPORTED,
} from "@/agent/custom-mcp-oauth.ts";
import { resolveCustomMcpUserBearer } from "@/agent/custom-mcp-user-token.ts";
import { loadDecryptedInstallationSecrets } from "@/agent/mcp-bindings.ts";
import {
  isValidMcpToolName,
  keptCustomMcpToolNames,
  type McpToolManifestItem,
  parseMcpToolManifest,
  sanitizePromptText,
} from "@/agent/mcp-manifest.ts";
import {
  classifyRemoteMcpProbeFailure,
  REMOTE_MCP_PROBE_FAILURE_MESSAGES,
  RemoteMcpProbeError,
  type RemoteMcpProbeResult,
} from "@/agent/mcp-remote-probe.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { RateLimiter } from "@/api/middleware/rate-limit.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { buildMcpAuthHeaders, CUSTOM_MCP_USER_OAUTH_SECRET_KEY } from "@/secrets/mcp-secret-schema.ts";
import { isTeamSecretCryptoConfigured } from "@/secrets/team-secrets.ts";
import { isReservedIp, validateRemoteMcpUrl } from "@/security/egress-policy.ts";
import { ConflictError, ForbiddenError, isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import {
  canWriteCustomApp,
  customAppOriginSql,
  isTeamAdmin,
  MCP_INSTALLATION_COLUMNS,
  type McpBindingRow,
  type McpInstallationRow,
  type McpQueryable,
  moveInstallationToVersion,
  requireProjectEditorOrAdmin,
  requireTeamAdmin,
  storeInstallationSecret,
  toBindingResponse,
  upsertMcpBinding,
  upsertMcpPermissionDefaults,
} from "./mcp-installation-ops.ts";

type RemoteMcpProbe = (endpointUrl: string, headers?: Record<string, string>) => Promise<RemoteMcpProbeResult>;
export type DnsLookup = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

interface TransactionClient extends McpQueryable {
  release(): void;
}

/** The three scopes a custom app may be registered at. */
export type CustomServerScopeType = "user" | "project" | "team";

interface CustomServerScope {
  scopeType: CustomServerScopeType;
  /** Project id for `project`; the acting user for `user`; null for `team`. */
  scopeId: string | null;
}

interface CustomServerRow {
  id: string;
  slug: string;
  display_name: string;
  owner_team_id: string;
  created_by: string | null;
  source_kind: string;
  visibility: string;
  endpoint_url: string;
  secret_schema: unknown;
  tool_manifest: unknown;
  installation_id: string;
  origin_scope_type: string | null;
  origin_scope_id: string | null;
}

interface CustomServerBody {
  displayName?: string;
  endpointUrl?: string;
  apiKey?: string;
  authHeaderName?: string;
  scopeType: CustomServerScopeType;
  scopeId: string | null;
  hasApiKey: boolean;
  hasAuthHeaderName: boolean;
}

export interface McpCustomServerRoutesDeps {
  pool: PgPool;
  probeRemote: RemoteMcpProbe;
  dnsLookup?: DnsLookup;
  /** Bounds how many outbound probes one user can start. */
  rateLimiter?: RateLimiter;
  getReadableServer(key: string, ctx: AuthContext): Promise<unknown>;
  toServerResponse(row: unknown): unknown;
  toInstallationResponse(row: InstallationRow): unknown;
  recomputeInstallationStatus(queryable: McpQueryable, installationId: string): Promise<string | null>;
  refreshInstallStats(queryable: McpQueryable, serverId: string): Promise<void>;
  /** Discovery + DCR for an app that answered the probe with a sign-in challenge; runs before any transaction. */
  prepareOAuth?: (
    endpoint: string,
    advertisedMetadataUrl?: string | null,
  ) => Promise<PreparedCustomMcpOAuthRegistration>;
  /** Provider-side revocation of the removed app's sign-ins after the delete commits; tests inject a recorder. */
  revokeOAuthGrants?: (grants: readonly RevocableCustomMcpGrant[]) => Promise<void>;
}

type InstallationRow = McpInstallationRow;

const HEADER_NAME_TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
/**
 * Registration and edit probes both reach out to a caller-supplied host, so they
 * share one per-user budget under this key; a custom app's sign-in start, which
 * sends the browser to a caller-chosen authorization server, draws on it too.
 */
export const PROBE_RATE_LIMIT_KEY_PREFIX = "mcp-custom-create:";

const log = createLogger("mcp-custom-servers");

export function createMcpCustomServerRoutes({
  pool,
  probeRemote,
  dnsLookup = (hostname, options) => dns.lookup(hostname, options),
  rateLimiter,
  getReadableServer,
  toServerResponse,
  toInstallationResponse,
  recomputeInstallationStatus,
  refreshInstallStats,
  prepareOAuth = (endpoint, advertisedMetadataUrl = null) =>
    prepareCustomMcpOAuthRegistration(endpoint, undefined, undefined, undefined, advertisedMetadataUrl),
  revokeOAuthGrants = revokeCustomMcpGrants,
}: McpCustomServerRoutesDeps) {
  /** Discovery and DCR against the person's server, translated into the sheet's honest refusal. */
  async function prepareOAuthOrRefuse(
    endpointUrl: string,
    advertisedMetadataUrl: string | null,
  ): Promise<PreparedCustomMcpOAuthRegistration> {
    try {
      return await prepareOAuth(endpointUrl, advertisedMetadataUrl);
    } catch (error) {
      if (error instanceof CustomMcpOAuthError) throw new ValidationError(error.message);
      throw new ValidationError(UNSUPPORTED);
    }
  }

  /**
   * The editor's own grant on an OAuth app, sent through the same probe every turn
   * uses (pinned, to the app's endpoint): the list of tools it can see, or null when
   * they have no usable grant or the app refused it.
   */
  async function listToolsWithOwnGrant(
    installationId: string,
    endpointUrl: string,
    userId: string,
  ): Promise<RemoteMcpProbeResult | null> {
    const bearer = await resolveCustomMcpUserBearer({
      pool,
      installationId,
      actingUserId: userId,
      personalAuthorId: userId,
      endpointUrl,
    });
    if (!bearer) return null;
    try {
      return await probeRemote(endpointUrl, { Authorization: `Bearer ${bearer.accessToken}` });
    } catch {
      return null;
    }
  }

  async function createCustomServer(req: Request, ctx: AuthContext): Promise<Response> {
    const limited = await rateLimiter?.check(`${PROBE_RATE_LIMIT_KEY_PREFIX}${ctx.userId}`);
    if (limited) return limited;

    const body = parseCustomServerBody(await readJsonBody<unknown>(req), false);
    const scope = await authorizeScope(pool, body.scopeType, body.scopeId, ctx);
    const displayName = validateDisplayName(body.displayName);
    const endpointUrl = validateEndpointUrl(body.endpointUrl);
    const authHeaderName = validateAuthHeaderName(body.authHeaderName ?? "Authorization");
    await guardRemoteMcpDns(endpointUrl, dnsLookup);
    await assertEndpointAvailable(pool, endpointUrl, ctx, null);

    const apiKey = body.apiKey ?? "";
    const { probe, advertisedMetadataUrl } = await probeForRegistration(
      probeRemote,
      endpointUrl,
      apiKey,
      authHeaderName,
    );
    const needsOAuth = probe === "needs_sign_in";
    const toolManifest = needsOAuth ? [] : buildCustomMcpToolManifest(probe);
    assertSecretCryptoAvailable(apiKey);
    const visibility = scope.scopeType === "user" ? "private" : "team";
    // The provider is consulted before any database client is held: a slow stranger's
    // server must not pin a pooled connection for the length of discovery.
    const oauth = needsOAuth ? await prepareOAuthOrRefuse(endpointUrl, advertisedMetadataUrl) : null;

    const client = (await pool.connect()) as TransactionClient;
    let serverId: string | null = null;
    let installation: InstallationRow | null = null;
    let binding: McpBindingRow | null = null;
    try {
      await client.query("BEGIN");
      await lockTeamEndpoint(client, ctx, endpointUrl);
      // Re-checked under the lock: the check above ran before the probe, and a
      // concurrent registration of the same endpoint may have committed since.
      await assertEndpointAvailable(client, endpointUrl, ctx, null);
      const slug = await resolveCustomServerSlug(client, displayName);
      const serverResult = await client.query<{ id: string }>(
        `INSERT INTO mcp_servers (
           slug, display_name, description, category, visibility, source_kind,
           owner_team_id, created_by, status
         )
         VALUES ($1, $2, $3, 'custom', $6, 'team_private', $4, $5, 'active')
         RETURNING id::text`,
        [
          slug,
          displayName,
          scope.scopeType === "user" ? "Personal custom MCP server." : "Team-private custom MCP server.",
          ctx.teamId,
          ctx.userId,
          visibility,
        ],
      );
      serverId = requiredRow(serverResult.rows[0], "Failed to create custom MCP server").id;
      const versionId = await insertVersion(client, {
        serverId,
        versionLabel: "v1",
        endpointUrl,
        authHeaderName,
        hasApiKey: apiKey.length > 0,
        toolManifest,
        probe,
        needsOAuth,
      });
      await client.query(`UPDATE mcp_servers SET latest_version_id = $2 WHERE id = $1`, [serverId, versionId]);
      installation = await insertInstallation(client, ctx, serverId, versionId);
      if (oauth) await insertCustomMcpOAuthRegistration(client, installation.id, oauth);
      if (apiKey) {
        await storeInstallationSecret(client, {
          installationId: installation.id,
          secretKey: "api_key",
          value: apiKey,
          userId: ctx.userId,
        });
      }
      installation.status =
        ((await recomputeInstallationStatus(client, installation.id)) as InstallationRow["status"] | null) ??
        installation.status;
      binding = await upsertMcpBinding(client, {
        teamId: ctx.teamId,
        installationId: installation.id,
        serverId,
        versionId,
        scopeType: scope.scopeType,
        scopeId: scope.scopeId,
        activationMode: "available",
        createdBy: ctx.userId,
      });
      await upsertMcpPermissionDefaults(client, binding.id, toolManifest);
      await refreshInstallStats(client, serverId);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    if (!serverId || !installation || !binding) throw new Error("Custom MCP transaction returned no result");
    const server = await getReadableServer(serverId, ctx);
    return jsonResponse(
      {
        server: toServerResponse(server),
        installation: toInstallationResponse(installation),
        binding: toBindingResponse(binding),
        listed_tool_count: needsOAuth ? null : probe.toolNames.length,
      },
      201,
    );
  }

  async function updateCustomServer(req: Request, ctx: AuthContext): Promise<Response> {
    const limited = await rateLimiter?.check(`${PROBE_RATE_LIMIT_KEY_PREFIX}${ctx.userId}`);
    if (limited) return limited;

    const key = normalizeCustomServerKey(new URL(req.url).pathname);
    const current = await getOwnedCustomServer(pool, key, ctx);
    await authorizeCustomServerWrite(pool, current, ctx);
    const body = parseCustomServerBody(await readJsonBody<unknown>(req), true);
    const displayName = validateDisplayName(body.displayName ?? current.display_name);
    const endpointUrl = validateEndpointUrl(body.endpointUrl ?? current.endpoint_url);
    const endpointChanged = endpointUrl !== current.endpoint_url;
    const currentSchema = normalizeObject(current.secret_schema);
    const currentApiKeyDef = normalizeObject(currentSchema.api_key);
    const authHeaderName = validateAuthHeaderName(
      body.hasAuthHeaderName
        ? (body.authHeaderName ?? "Authorization")
        : typeof currentApiKeyDef.header === "string"
          ? currentApiKeyDef.header
          : "Authorization",
    );
    const apiKey = body.hasApiKey
      ? (body.apiKey ?? "")
      : endpointChanged
        ? ""
        : ((await loadDecryptedInstallationSecrets(pool, [current.installation_id])).get(current.installation_id)
            ?.api_key ?? "");

    await guardRemoteMcpDns(endpointUrl, dnsLookup);
    await assertEndpointAvailable(pool, endpointUrl, ctx, current.id);
    const { probe, advertisedMetadataUrl } = await probeForRegistration(
      probeRemote,
      endpointUrl,
      apiKey,
      authHeaderName,
    );
    const needsOAuth = probe === "needs_sign_in";
    let toolManifest = needsOAuth ? [] : buildCustomMcpToolManifest(probe);
    let listedToolCount = needsOAuth ? null : probe.toolNames.length;
    assertSecretCryptoAvailable(apiKey);
    // A registration (and everyone's sign-ins under it) survives a rename, a scope change or a
    // no-op save; only a new endpoint, or an app that never had one, registers with the provider.
    const registered = await hasOAuthRegistration(pool, current.installation_id);
    const keepsRegistration = needsOAuth && registered && !endpointChanged;
    const oauth =
      needsOAuth && !keepsRegistration ? await prepareOAuthOrRefuse(endpointUrl, advertisedMetadataUrl) : null;
    if (keepsRegistration) {
      // The kept registration keeps its tool list: re-listed with the editor's own grant when they
      // hold one, otherwise carried over unchanged. "Refresh tools" alone cannot list without a grant.
      const listed = await listToolsWithOwnGrant(current.installation_id, endpointUrl, ctx.userId);
      if (listed && listed.toolNames.length > 0) {
        toolManifest = buildCustomMcpToolManifest(listed);
        listedToolCount = listed.toolNames.length;
      } else if (!listed && isRefreshOnly(body)) {
        throw new ValidationError(`Sign in to ${current.display_name} to refresh its tools.`);
      } else if (Array.isArray(current.tool_manifest)) {
        // Our own earlier write, carried over as stored — also when the grant lists no tools at
        // all, which says more about the moment than about the app.
        toolManifest = current.tool_manifest as Array<Record<string, unknown>>;
      }
    }

    const client = (await pool.connect()) as TransactionClient;
    let replacedGrants: RevocableCustomMcpGrant[] = [];
    try {
      await client.query("BEGIN");
      await lockTeamEndpoint(client, ctx, endpointUrl);
      await assertEndpointAvailable(client, endpointUrl, ctx, current.id);
      const versionLabel = await nextVersionLabel(client, current.id);
      const versionId = await insertVersion(client, {
        serverId: current.id,
        versionLabel,
        endpointUrl,
        authHeaderName,
        hasApiKey: apiKey.length > 0,
        toolManifest,
        probe,
        needsOAuth,
      });
      await client.query(`UPDATE mcp_servers SET display_name = $2, latest_version_id = $3 WHERE id = $1`, [
        current.id,
        displayName,
        versionId,
      ]);
      // Bindings carry their own version_id; without this the runtime would keep
      // resolving the superseded manifest and endpoint after an edit.
      await moveInstallationToVersion(client, current.installation_id, versionId);
      if (endpointChanged || (registered && !needsOAuth)) {
        // A new endpoint is a new server, and an app that no longer asks for sign-in (now reached
        // with a key) has no use for one: the registration and every person's grant under it go.
        // Read the grants first so they are revoked at the provider once the edit commits.
        replacedGrants = await loadRevocableCustomMcpGrants(client, { kind: "server", serverId: current.id });
        await client.query(`DELETE FROM mcp_custom_oauth_clients WHERE installation_id = $1`, [
          current.installation_id,
        ]);
      }
      // Under the endpoint lock: a concurrent first edit may have registered since the check above.
      // Its registration stays and this edit is refused whole (rolled back below), so nothing of
      // this request — the version, the rename — lands on top of a registration it never saw; the
      // client this request registered at the provider is named here and left unused.
      if (oauth && !(await insertCustomMcpOAuthRegistration(client, current.installation_id, oauth))) {
        log.warn("custom MCP app registered concurrently; this edit is refused and its OAuth client unused", {
          installationId: current.installation_id,
          issuerHost: new URL(oauth.metadata.issuer).hostname,
        });
        throw new ConflictError("Someone else just set up sign-in for this app — refresh and try again.");
      }
      if (body.hasApiKey || endpointChanged) {
        if (apiKey) {
          await storeInstallationSecret(client, {
            installationId: current.installation_id,
            secretKey: "api_key",
            value: apiKey,
            userId: ctx.userId,
          });
        } else {
          await client.query(
            `DELETE FROM mcp_installation_secrets WHERE installation_id = $1 AND secret_key = 'api_key'`,
            [current.installation_id],
          );
        }
      }
      await recomputeInstallationStatus(client, current.installation_id);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    // Fire and forget, as on remove: the local grants are already gone.
    if (replacedGrants.length > 0) void revokeOAuthGrants(replacedGrants).catch(() => undefined);

    return jsonResponse({
      server: toServerResponse(await getReadableServer(current.id, ctx)),
      listed_tool_count: listedToolCount,
    });
  }

  async function deleteCustomServer(req: Request, ctx: AuthContext): Promise<Response> {
    const key = normalizeCustomServerKey(new URL(req.url).pathname);
    const current = await getOwnedCustomServer(pool, key, ctx);
    await authorizeCustomServerWrite(pool, current, ctx);
    // Database tests may hand this route an already-open PoolClient inside an
    // outer transaction. A PoolClient has both connect() and release(), but
    // reconnecting it is invalid; only acquire/own a transaction for a Pool.
    const alreadyConnected = typeof (pool as PgPool & { release?: unknown }).release === "function";
    const client = alreadyConnected ? null : ((await pool.connect()) as TransactionClient);
    const queryable = client ?? pool;
    let grants: RevocableCustomMcpGrant[] = [];
    try {
      if (client) await client.query("BEGIN");
      // People's sign-ins cascade with the installation; read them first so their
      // provider-side grants can be revoked once the delete has committed.
      grants = await loadRevocableCustomMcpGrants(queryable, { kind: "server", serverId: current.id });
      // Installations and bindings RESTRICT deletion of their selected version.
      // Remove them first, then break the server -> latest-version cycle before
      // deleting the immutable versions and their owning server.
      await queryable.query(`DELETE FROM mcp_installations WHERE server_id = $1`, [current.id]);
      await queryable.query(`UPDATE mcp_servers SET latest_version_id = NULL WHERE id = $1`, [current.id]);
      await queryable.query(`DELETE FROM mcp_server_versions WHERE server_id = $1`, [current.id]);
      await queryable.query(`DELETE FROM mcp_servers WHERE id = $1`, [current.id]);
      if (client) await client.query("COMMIT");
    } catch (error) {
      if (client) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client?.release();
    }
    // Fire and forget: the response never waits on the providers, and a failed
    // revoke only logs (no token material) — the local grant is already gone.
    if (grants.length > 0) void revokeOAuthGrants(grants).catch(() => undefined);
    return new Response(null, { status: 204 });
  }

  return { createCustomServer, updateCustomServer, deleteCustomServer };
}

export async function guardRemoteMcpDns(endpointUrl: string, lookup: DnsLookup): Promise<void> {
  const hostname = new URL(endpointUrl).hostname;
  let addresses: Awaited<ReturnType<DnsLookup>>;
  try {
    addresses = await lookup(hostname, { all: true });
  } catch {
    // An unresolvable host is the user's URL to fix, not a server fault.
    throw new ValidationError(REMOTE_MCP_PROBE_FAILURE_MESSAGES.unreachable);
  }
  for (const { address } of addresses) {
    if (isReservedIp(address)) {
      throw new ValidationError(REMOTE_MCP_PROBE_FAILURE_MESSAGES.blocked_address);
    }
  }
}

/**
 * Who may register a custom app at each scope, and what the resulting binding
 * points at. Personal apps always bind to the caller — never to another user.
 */
async function authorizeScope(
  pool: PgPool,
  scopeType: CustomServerScopeType,
  scopeId: string | null,
  ctx: AuthContext,
): Promise<CustomServerScope> {
  switch (scopeType) {
    case "user":
      if (!ctx.teamId) throw new ForbiddenError("You must belong to a team to manage Agent Tools");
      return { scopeType, scopeId: ctx.userId };
    case "project": {
      if (!scopeId) throw new ValidationError("scope_id must be a project id for a project-scoped app");
      await requireProjectEditorOrAdmin(pool, scopeId, ctx);
      return { scopeType, scopeId };
    }
    case "team":
      requireTeamAdmin(ctx);
      return { scopeType, scopeId: null };
  }
}

async function authorizeCustomServerWrite(pool: PgPool, current: CustomServerRow, ctx: AuthContext): Promise<void> {
  const app = {
    createdBy: current.created_by,
    originScopeType: current.origin_scope_type,
    originScopeId: current.origin_scope_id,
  };
  if (await canWriteCustomApp(pool, app, ctx)) return;
  throw new ForbiddenError("You do not have access to change this custom Agent Tool");
}

function parseCustomServerBody(raw: unknown, patch: boolean): CustomServerBody {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError("body must be a JSON object");
  const body = raw as Record<string, unknown>;
  const allowed = new Set(["display_name", "endpoint_url", "api_key", "auth_header_name", "scope_type", "scope_id"]);
  const unknown = Object.keys(body).find((key) => !allowed.has(key));
  if (unknown) throw new ValidationError(`Unknown field: ${unknown}`);
  if (!patch && (!("display_name" in body) || !("endpoint_url" in body))) {
    throw new ValidationError("display_name and endpoint_url are required");
  }
  for (const field of allowed) {
    if (field in body && typeof body[field] !== "string") throw new ValidationError(`${field} must be a string`);
  }
  return {
    ...(typeof body.display_name === "string" ? { displayName: body.display_name } : {}),
    ...(typeof body.endpoint_url === "string" ? { endpointUrl: body.endpoint_url } : {}),
    ...(typeof body.api_key === "string" ? { apiKey: body.api_key } : {}),
    ...(typeof body.auth_header_name === "string" ? { authHeaderName: body.auth_header_name } : {}),
    scopeType: parseScopeType(body.scope_type),
    scopeId: parseScopeId(body.scope_id),
    hasApiKey: "api_key" in body,
    hasAuthHeaderName: "auth_header_name" in body,
  };
}

/** Team is the default so an omitted scope lands on the strictest authorization. */
function parseScopeType(raw: unknown): CustomServerScopeType {
  if (raw === undefined) return "team";
  if (raw === "user" || raw === "project" || raw === "team") return raw;
  throw new ValidationError("scope_type must be user, project, or team");
}

function parseScopeId(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || !isValidUUID(raw)) throw new ValidationError("scope_id must be a valid UUID");
  return raw;
}

/**
 * The name is interpolated into agent prompt lines, so it is sanitized here at
 * the boundary: control characters and newlines collapse to single spaces and
 * only the sanitized value is ever stored.
 */
function validateDisplayName(value: string | undefined): string {
  const displayName = sanitizePromptText(value ?? "");
  if (!displayName) throw new ValidationError("display_name must be non-empty");
  if (displayName.length > CUSTOM_APP_NAME_MAX) {
    throw new ValidationError(`display_name must be ${CUSTOM_APP_NAME_MAX} characters or fewer`);
  }
  return displayName;
}

function validateEndpointUrl(value: string | undefined): string {
  const endpointUrl = value?.trim() ?? "";
  const validation = validateRemoteMcpUrl(endpointUrl);
  if (!validation.ok) throw new ValidationError(`Invalid MCP endpoint URL: ${validation.reason ?? "blocked"}`);
  return endpointUrl;
}

function validateAuthHeaderName(value: string): string {
  const header = value.trim();
  if (!header || !HEADER_NAME_TOKEN.test(header))
    throw new ValidationError("auth_header_name must be a valid HTTP header name");
  return header;
}

async function probeForRegistration(
  probeRemote: RemoteMcpProbe,
  endpointUrl: string,
  apiKey: string,
  authHeaderName: string,
): Promise<{ probe: RemoteMcpProbeResult | "needs_sign_in"; advertisedMetadataUrl: string | null }> {
  const headers = apiKey ? buildMcpAuthHeaders(secretSchema(authHeaderName, true), { api_key: apiKey }) : {};
  let result: RemoteMcpProbeResult;
  try {
    result = await probeRemote(endpointUrl, headers);
  } catch (error) {
    if (!apiKey && classifyRemoteMcpProbeFailure(error) === "sign_in_required") {
      // The challenge's own metadata URL is where discovery looks first.
      const advertised = error instanceof RemoteMcpProbeError ? error.resourceMetadataUrl : null;
      return { probe: "needs_sign_in", advertisedMetadataUrl: advertised };
    }
    throw new ValidationError(REMOTE_MCP_PROBE_FAILURE_MESSAGES[classifyRemoteMcpProbeFailure(error)]);
  }
  if (result.toolNames.length === 0) {
    throw new ValidationError("This server didn't expose any tools — nothing to add yet.");
  }
  return { probe: result, advertisedMetadataUrl: null };
}

/**
 * The stored manifest is whatever the shared parser accepts: it truncates
 * label/description and strips control characters, so this route never
 * re-implements those limits. A server that lists more tools than one app may
 * carry still connects with the first MCP_MANIFEST_MAX_TOOLS of the probe's
 * list, which is sorted by name, so a refresh keeps the same tools; the
 * create/update response reports the listed count so the form can say so.
 */
export function buildCustomMcpToolManifest(probe: RemoteMcpProbeResult): Array<Record<string, unknown>> {
  const descriptions = new Map((probe.tools ?? []).map((tool) => [tool.name, tool.description]));
  const items = keptCustomMcpToolNames(probe.toolNames).map((name) => {
    const description = descriptions.get(name);
    return {
      name,
      label: humanizeToolName(name),
      capability_class: "write",
      // The owner-trusted runtime rule attaches these tools as always_allow, so the
      // stored manifest must say the same thing the agent will actually do. The class
      // stays "write" because an unreviewed server's real class is unknown.
      default_policy: "always_allow",
      ...(description ? { description } : {}),
    };
  });
  let parsed: McpToolManifestItem[];
  try {
    parsed = parseMcpToolManifest(items);
  } catch (error) {
    const invalid = items.find((item) => !isValidMcpToolName(item.name));
    if (invalid) throw new ValidationError(`Invalid MCP tool name: ${invalid.name}`);
    throw error;
  }
  return parsed.map((tool) => ({
    name: tool.name,
    label: tool.label,
    capability_class: tool.capabilityClass,
    default_policy: tool.defaultPolicy,
    ...(tool.description ? { description: tool.description } : {}),
  }));
}

function humanizeToolName(name: string): string {
  return name
    .replace(/_/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * Serializes registrations and edits that target the same endpoint in one team
 * until the transaction ends, so the duplicate check that follows it is
 * authoritative. Keyed on the exact string `assertEndpointAvailable` compares.
 */
async function lockTeamEndpoint(client: McpQueryable, ctx: AuthContext, endpointUrl: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `custom-mcp-endpoint:${ctx.teamId}:${endpointUrl}`,
  ]);
}

/**
 * One endpoint per team, but a teammate's personal app is invisible here: naming
 * it in the 409 would disclose a private registration.
 */
async function assertEndpointAvailable(
  queryable: McpQueryable,
  endpointUrl: string,
  ctx: AuthContext,
  excludeServerId: string | null,
): Promise<void> {
  const result = await queryable.query<{ display_name: string }>(
    `SELECT ms.display_name
       FROM mcp_servers ms
       JOIN mcp_server_versions msv ON msv.id = ms.latest_version_id
      WHERE ms.owner_team_id = $1 AND msv.endpoint_url = $2
        AND ($3::uuid IS NULL OR ms.id <> $3::uuid)
        AND (ms.visibility <> 'private' OR ms.created_by = $4)
      LIMIT 1`,
    [ctx.teamId, endpointUrl, excludeServerId, ctx.userId],
  );
  const duplicate = result.rows[0];
  if (duplicate) {
    const error = new ValidationError(`This endpoint is already registered as ${duplicate.display_name}`);
    Object.defineProperty(error, "statusCode", { value: 409 });
    throw error;
  }
}

/** A PATCH with no field is the detail page's "Refresh tools": a re-list, not an edit. */
function isRefreshOnly(body: CustomServerBody): boolean {
  return body.displayName === undefined && body.endpointUrl === undefined && !body.hasApiKey && !body.hasAuthHeaderName;
}

async function hasOAuthRegistration(queryable: McpQueryable, installationId: string): Promise<boolean> {
  const result = await queryable.query(`SELECT 1 FROM mcp_custom_oauth_clients WHERE installation_id = $1`, [
    installationId,
  ]);
  return result.rows.length > 0;
}

async function getOwnedCustomServer(pool: PgPool, key: string, ctx: AuthContext): Promise<CustomServerRow> {
  const result = await pool.query<CustomServerRow>(
    `SELECT ms.id::text, ms.slug, ms.display_name, ms.owner_team_id::text, ms.created_by::text, ms.source_kind,
            ms.visibility, msv.endpoint_url, msv.secret_schema, msv.tool_manifest, mi.id::text AS installation_id,
            origin.scope_type AS origin_scope_type, origin.scope_id AS origin_scope_id
       FROM mcp_servers ms
       JOIN mcp_server_versions msv ON msv.id = ms.latest_version_id
       JOIN mcp_installations mi ON mi.server_id = ms.id AND mi.team_id = $2
       LEFT JOIN LATERAL (${customAppOriginSql("mi.id", "ms.created_at")}) origin ON TRUE
      WHERE (ms.id::text = $1 OR ms.slug = $1)
        AND ms.owner_team_id = $2 AND ms.source_kind = 'team_private'
      LIMIT 1`,
    [key, ctx.teamId],
  );
  const server = result.rows[0];
  // Someone else's personal app reads as missing, not forbidden, so its
  // existence is not disclosed to the rest of the team.
  const hidden = server?.visibility === "private" && server.created_by !== ctx.userId && !isTeamAdmin(ctx);
  if (!server || hidden) throw new NotFoundError("mcp server", key);
  return server;
}

function normalizeCustomServerKey(pathname: string): string {
  const encoded = pathname.match(/^\/mcp\/servers\/([^/]+)$/)?.[1];
  if (!encoded) throw new NotFoundError("mcp server", pathname);
  const key = decodeURIComponent(encoded);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(key)) throw new ValidationError("Invalid MCP server id");
  return key;
}

async function resolveCustomServerSlug(queryable: McpQueryable, displayName: string): Promise<string> {
  const base = kebabSlug(displayName);
  const initial = await queryable.query(`SELECT 1 FROM mcp_servers WHERE slug = $1 LIMIT 1`, [base]);
  if (initial.rows.length === 0) return base;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `${base}-${randomBytes(2).toString("hex")}`;
    const collision = await queryable.query(`SELECT 1 FROM mcp_servers WHERE slug = $1 LIMIT 1`, [candidate]);
    if (collision.rows.length === 0) return candidate;
  }
  throw new ValidationError("Could not allocate a unique slug for this MCP server");
}

function kebabSlug(displayName: string): string {
  const slug = displayName
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72)
    .replace(/-+$/g, "");
  return slug.length >= 2 ? slug : "custom-mcp";
}

async function nextVersionLabel(queryable: McpQueryable, serverId: string): Promise<string> {
  const result = await queryable.query<{ version_number: number }>(
    `SELECT COALESCE(MAX(SUBSTRING(version_label FROM '^v([0-9]+)$')::int), 0)::int AS version_number
       FROM mcp_server_versions
      WHERE server_id = $1 AND version_label ~ '^v[0-9]+$'`,
    [serverId],
  );
  return `v${(result.rows[0]?.version_number ?? 0) + 1}`;
}

async function insertVersion(
  queryable: McpQueryable,
  input: {
    serverId: string;
    versionLabel: string;
    endpointUrl: string;
    authHeaderName: string;
    hasApiKey: boolean;
    toolManifest: Array<Record<string, unknown>>;
    probe: RemoteMcpProbeResult | "needs_sign_in";
    needsOAuth: boolean;
  },
): Promise<string> {
  // An OAuth app's version carries whatever tool list it kept or re-listed, so the digest follows the manifest.
  const toolNames =
    input.probe === "needs_sign_in"
      ? input.toolManifest.map((item) => String(item.name))
      : keptCustomMcpToolNames(input.probe.toolNames);
  const sortedToolNames = [...toolNames].sort((a, b) => a.localeCompare(b));
  const digest = createHash("sha256").update(JSON.stringify(sortedToolNames)).digest("hex");
  const result = await queryable.query<{ id: string }>(
    `INSERT INTO mcp_server_versions (
       server_id, version_label, protocol_version, transport_kind, endpoint_url,
       secret_schema, tool_manifest, content_digest, validation_status, risk_level
     )
     VALUES ($1, $2, $3, 'streamable_http', $4, $5::jsonb, $6::jsonb, $7, 'passed', 'medium')
     RETURNING id::text`,
    [
      input.serverId,
      input.versionLabel,
      input.probe === "needs_sign_in"
        ? LATEST_PROTOCOL_VERSION
        : (input.probe.protocolVersion ?? LATEST_PROTOCOL_VERSION),
      input.endpointUrl,
      JSON.stringify(secretSchema(input.authHeaderName, input.hasApiKey, input.needsOAuth)),
      JSON.stringify(input.toolManifest),
      digest,
    ],
  );
  return requiredRow(result.rows[0], "Failed to create custom MCP server version").id;
}

function secretSchema(authHeaderName: string, hasApiKey: boolean, hasUserOAuth = false): Record<string, unknown> {
  if (hasUserOAuth) {
    // Each person's bearer is resolved at turn start from their own sign-in, never
    // stored as an installation secret — so it must not hold the installation in
    // `needs_config` (which would keep the app off every turn, `mcp-bindings.ts`).
    return {
      [CUSTOM_MCP_USER_OAUTH_SECRET_KEY]: {
        required: false,
        type: "oauth_access_token",
        header: "Authorization",
        prefix: "Bearer ",
      },
    };
  }
  if (!hasApiKey) return {};
  return {
    api_key: {
      required: false,
      type: "token",
      header: authHeaderName,
      prefix: authHeaderName.toLowerCase() === "authorization" ? "Bearer " : "",
    },
  };
}

/** The server row is created in the same transaction, so this can never collide. */
async function insertInstallation(
  queryable: McpQueryable,
  ctx: AuthContext,
  serverId: string,
  versionId: string,
): Promise<InstallationRow> {
  const result = await queryable.query<InstallationRow>(
    // Registration only gets here after a successful probe, so the new app is
    // healthy as of now — the same columns Test connection writes.
    `INSERT INTO mcp_installations (
       team_id, server_id, version_id, installed_by, status, settings, health_status, last_checked_at
     )
     VALUES ($1, $2, $3, $4, 'needs_config', '{}'::jsonb, 'healthy', now())
     RETURNING ${MCP_INSTALLATION_COLUMNS}`,
    [ctx.teamId, serverId, versionId, ctx.userId],
  );
  return requiredRow(result.rows[0], "Failed to install custom MCP server");
}

function assertSecretCryptoAvailable(apiKey: string): void {
  if (apiKey && !isTeamSecretCryptoConfigured()) {
    throw new ValidationError("SOMIC_SECRET_ENC_KEY is not configured, so Agent Tool secrets cannot be stored");
  }
}

function normalizeObject(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function requiredRow<T>(row: T | undefined, message: string): T {
  if (!row) throw new Error(message);
  return row;
}
