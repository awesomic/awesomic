/**
 * Agent Tools route handlers.
 *
 * MCP is executable integration state, so this route intentionally stays
 * separate from the passive Skills directory even though the catalog/install
 * shape is similar.
 */

import { type CustomMcpUserOAuthProjection, projectCustomMcpUserOAuth } from "@/agent/custom-mcp-oauth.ts";
import { resolveCustomMcpUserBearer } from "@/agent/custom-mcp-user-token.ts";
import { computeRequiresGateway, loadDecryptedInstallationSecrets } from "@/agent/mcp-bindings.ts";
import { keptCustomMcpToolNames, mcpToolNamesMatch, parseMcpToolManifest } from "@/agent/mcp-manifest.ts";
import {
  probeRemoteMcpEndpoint,
  REMOTE_MCP_PROBE_FAILURE_MESSAGES,
  RemoteMcpProbeError,
  type RemoteMcpProbeResult,
} from "@/agent/mcp-remote-probe.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { RateLimiter } from "@/api/middleware/rate-limit.ts";
import { requireTaskOwnerOrAdmin, requireTaskViewer } from "@/api/middleware/require-owner.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { accessRoleAllows, authorizeProjectForActor } from "@/projects/collaboration.ts";
import { viewerScopeSql } from "@/projects/viewer-scope.ts";
import {
  buildMcpAuthHeaders,
  CUSTOM_MCP_USER_OAUTH_SECRET_KEY,
  hasPerPersonOAuth,
  requiredSecretKeys,
} from "@/secrets/mcp-secret-schema.ts";
import { isTeamSecretCryptoConfigured } from "@/secrets/team-secrets.ts";
import { validateRemoteMcpUrl } from "@/security/egress-policy.ts";
import { ForbiddenError, isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import { createMcpCustomServerRoutes, type DnsLookup } from "./mcp-custom-servers.ts";
import {
  canWriteCustomApp,
  clearInstallationHealth,
  customAppOriginSql,
  MCP_INSTALLATION_COLUMNS,
  type McpBindingResponse,
  type McpBindingRow,
  type McpHealthStatus,
  type McpInstallationRow,
  type McpInstallationStatus,
  type McpQueryable,
  requireInstallationManager,
  requireProjectEditorOrAdmin,
  requireTeamAdmin,
  storeInstallationSecret,
  toBindingResponse,
  upsertMcpBinding,
  upsertMcpPermissionDefaults,
} from "./mcp-installation-ops.ts";
import { recomputeMcpInstallationStatus } from "./mcp-status.ts";

export type { McpBindingResponse } from "./mcp-installation-ops.ts";

type McpSourceKind = "system" | "verified_remote" | "verified_proxy" | "external_registry" | "team_private";
type McpVisibility = "private" | "team" | "public" | "community" | "hidden";
type McpServerStatus = "active" | "pending_review" | "quarantined" | "disabled";
type McpRiskLevel = "low" | "medium" | "high" | "critical";
type McpValidationStatus = "pending" | "passed" | "failed" | "quarantined";
type McpTransportKind = "stdio" | "streamable_http" | "sse_legacy" | "somic_gateway" | "workspace_local";
type McpSort = "popular" | "recently_updated" | "risk";
type RemoteMcpProbe = (endpointUrl: string, headers?: Record<string, string>) => Promise<RemoteMcpProbeResult>;

const UUID_OR_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const SECRET_KEY_REGEX = /^[a-zA-Z0-9_.-]+$/;

interface McpServerRow {
  id: string;
  slug: string;
  display_name: string;
  description: string;
  category: string;
  tags: string[];
  visibility: McpVisibility;
  source_kind: McpSourceKind;
  source_url: string | null;
  source_repo: string | null;
  owner_team_id: string | null;
  created_by: string | null;
  status: McpServerStatus;
  latest_version_id: string | null;
  version_label: string | null;
  protocol_version: string | null;
  transport_kind: McpTransportKind | null;
  endpoint_url: string | null;
  settings_schema: unknown;
  secret_schema: unknown;
  tool_manifest: unknown;
  content_digest: string | null;
  registry_name: string | null;
  registry_metadata: unknown;
  risk_level: McpRiskLevel | null;
  validation_status: McpValidationStatus | null;
  validation_report: unknown;
  total_installs: number;
  active_installs: number;
  total_calls: number;
  successful_calls: number;
  failed_calls: number;
  last_successful_call: string | null;
  last_failed_call: string | null;
  installation_id: string | null;
  installation_status: McpInstallationStatus | null;
  installation_settings: unknown;
  health_status: McpHealthStatus | null;
  last_checked_at: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  custom_scope_type: string | null;
  custom_scope_id: string | null;
  oauth_issuer: string | null;
  oauth_resource: string | null;
  oauth_signed_in: boolean | null;
  oauth_access_expires_at: string | null;
  oauth_refreshable: boolean | null;
  oauth_unavailable: boolean | null;
  created_at: string;
  updated_at: string;
}

export interface McpServerResponse {
  id: string;
  slug: string;
  display_name: string;
  description: string;
  category: string;
  tags: string[];
  visibility: McpVisibility;
  source_kind: McpSourceKind;
  source_url: string | null;
  source_repo: string | null;
  owner_team_id: string | null;
  created_by: string | null;
  status: McpServerStatus;
  latest_version_id: string | null;
  version_label: string | null;
  protocol_version: string | null;
  transport_kind: McpTransportKind | null;
  endpoint_url: string | null;
  settings_schema: Record<string, unknown>;
  secret_schema: Record<string, unknown>;
  tool_manifest: unknown[];
  content_digest: string | null;
  registry_name: string | null;
  registry_metadata: Record<string, unknown>;
  risk_level: McpRiskLevel;
  validation_status: McpValidationStatus | null;
  validation_report: Record<string, unknown>;
  total_installs: number;
  active_installs: number;
  total_calls: number;
  successful_calls: number;
  failed_calls: number;
  last_successful_call: string | null;
  last_failed_call: string | null;
  installation_id: string | null;
  installation_status: McpInstallationStatus | null;
  installation_settings: Record<string, unknown>;
  health_status: McpHealthStatus;
  last_checked_at: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  installed: boolean;
  connected: boolean;
  /** Who a Custom app reaches; null for catalog apps. */
  scope_type: CustomAppScope | null;
  scope_id: string | null;
  user_oauth: CustomMcpUserOAuthProjection | null;
  created_at: string;
  updated_at: string;
}

/** The scopes a Custom app can be created at; any other binding scope reads as null. */
const CUSTOM_APP_SCOPES = ["user", "project", "team"] as const;
type CustomAppScope = (typeof CUSTOM_APP_SCOPES)[number];

function customAppScope(value: string | null): CustomAppScope | null {
  return CUSTOM_APP_SCOPES.find((scope) => scope === value) ?? null;
}

export interface McpInstallationResponse {
  id: string;
  team_id: string;
  server_id: string;
  version_id: string;
  installed_by: string | null;
  status: McpInstallationStatus;
  settings: Record<string, unknown>;
  health_status: McpHealthStatus;
  last_checked_at: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  created_at: string;
  updated_at: string;
}

/** `/mcp/availability` rows carry the server identity the `/` menu renders. */
interface McpAvailabilityRow extends McpBindingRow {
  slug: string;
  display_name: string;
}

export interface McpAvailabilityResponse extends McpBindingResponse {
  slug: string;
  display_name: string;
}

function toAvailabilityResponse(row: McpAvailabilityRow): McpAvailabilityResponse {
  return { ...toBindingResponse(row), slug: row.slug, display_name: row.display_name };
}

function serverSelectSql(): string {
  return `
    SELECT
      ms.id::text,
      ms.slug,
      ms.display_name,
      ms.description,
      ms.category,
      ms.tags,
      ms.visibility,
      ms.source_kind,
      ms.source_url,
      ms.source_repo,
      ms.owner_team_id::text,
      ms.created_by::text,
      ms.status,
      ms.latest_version_id::text,
      msv.version_label,
      msv.protocol_version,
      msv.transport_kind,
      msv.endpoint_url,
      msv.settings_schema,
      msv.secret_schema,
      msv.tool_manifest,
      msv.content_digest,
      msv.registry_name,
      msv.registry_metadata,
      msv.risk_level,
      msv.validation_status,
      msv.validation_report,
      COALESCE(stats.total_installs, 0)::int AS total_installs,
      COALESCE(stats.active_installs, 0)::int AS active_installs,
      COALESCE(stats.total_calls, 0)::int AS total_calls,
      COALESCE(stats.successful_calls, 0)::int AS successful_calls,
      COALESCE(stats.failed_calls, 0)::int AS failed_calls,
      stats.last_successful_call::text,
      stats.last_failed_call::text,
      mi.id::text AS installation_id,
      mi.status AS installation_status,
      mi.settings AS installation_settings,
      mi.health_status,
      mi.last_checked_at::text,
      mi.last_error_code,
      mi.last_error_message,
      custom_scope.scope_type AS custom_scope_type,
      custom_scope.scope_id AS custom_scope_id,
      oauth.issuer AS oauth_issuer,
      oauth.resource AS oauth_resource,
      (oauth_token.id IS NOT NULL) AS oauth_signed_in,
      oauth_token.access_expires_at::text AS oauth_access_expires_at,
      (oauth_token.refresh_ciphertext IS NOT NULL) AS oauth_refreshable,
      (custom_scope.scope_type = 'team' AND ms.created_by IS DISTINCT FROM $2::uuid
        AND ${viewerScopeSql("$1::uuid", "$2::uuid")} = 'own') AS oauth_unavailable,
      ms.created_at::text,
      ms.updated_at::text
    FROM mcp_servers ms
    LEFT JOIN mcp_server_versions msv ON msv.id = ms.latest_version_id
    LEFT JOIN mcp_stats stats ON stats.server_id = ms.id
    LEFT JOIN mcp_installations mi ON mi.server_id = ms.id AND mi.team_id = $1 AND mi.status <> 'revoked'
    LEFT JOIN LATERAL (${customAppOriginSql("mi.id", "ms.created_at")}) custom_scope
      ON ms.source_kind = 'team_private'
    LEFT JOIN mcp_custom_oauth_clients oauth ON oauth.installation_id = mi.id
    LEFT JOIN mcp_user_oauth_tokens oauth_token
      ON oauth_token.installation_id = mi.id AND oauth_token.user_id = $2::uuid
  `;
}

function canReadServer(
  row: Pick<McpServerRow, "created_by" | "owner_team_id" | "status" | "visibility">,
  ctx: AuthContext,
) {
  if (row.visibility === "hidden") return ctx.userRole === "admin" && row.status !== "disabled";
  // A `private` server is one person's personal app. Team ownership exists for
  // billing and cleanup, so it must not also make the app readable — or
  // bindable — by the rest of the team.
  if (row.visibility === "private") return row.created_by === ctx.userId || ctx.userRole === "admin";
  if (row.created_by === ctx.userId) return true;
  if (row.owner_team_id && row.owner_team_id === ctx.teamId && row.status !== "disabled") return true;
  return row.status !== "disabled" && (row.visibility === "public" || row.visibility === "community");
}

function toServerResponse(row: McpServerRow): McpServerResponse {
  const toolManifest = safeArray(row.tool_manifest);
  return {
    id: row.id,
    slug: row.slug,
    display_name: row.display_name,
    description: row.description,
    category: row.category,
    tags: row.tags ?? [],
    visibility: row.visibility,
    source_kind: row.source_kind,
    source_url: row.source_url,
    source_repo: row.source_repo,
    owner_team_id: row.owner_team_id,
    created_by: row.created_by,
    status: row.status,
    latest_version_id: row.latest_version_id,
    version_label: row.version_label,
    protocol_version: row.protocol_version,
    transport_kind: row.transport_kind,
    endpoint_url: row.endpoint_url,
    settings_schema: safeObject(row.settings_schema),
    secret_schema: safeObject(row.secret_schema),
    tool_manifest: toolManifest,
    content_digest: row.content_digest,
    registry_name: row.registry_name,
    registry_metadata: safeObject(row.registry_metadata),
    risk_level: row.risk_level ?? "low",
    validation_status: row.validation_status,
    validation_report: safeObject(row.validation_report),
    total_installs: row.total_installs,
    active_installs: row.active_installs,
    total_calls: row.total_calls,
    successful_calls: row.successful_calls,
    failed_calls: row.failed_calls,
    last_successful_call: row.last_successful_call,
    last_failed_call: row.last_failed_call,
    installation_id: row.installation_id,
    installation_status: row.installation_status,
    installation_settings: safeObject(row.installation_settings),
    health_status: row.health_status ?? "unknown",
    last_checked_at: row.last_checked_at,
    last_error_code: row.last_error_code,
    last_error_message: row.last_error_message,
    installed: Boolean(row.installation_id),
    connected: row.installation_status === "configured",
    scope_type: customAppScope(row.custom_scope_type),
    scope_id: customAppScope(row.custom_scope_type) === "project" ? row.custom_scope_id : null,
    user_oauth: projectCustomMcpUserOAuth(row),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toInstallationResponse(row: McpInstallationRow): McpInstallationResponse {
  return {
    id: row.id,
    team_id: row.team_id,
    server_id: row.server_id,
    version_id: row.version_id,
    installed_by: row.installed_by,
    status: row.status,
    settings: safeObject(row.settings),
    health_status: row.health_status,
    last_checked_at: row.last_checked_at,
    last_error_code: row.last_error_code,
    last_error_message: row.last_error_message,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function normalizeServerKey(pathname: string, suffix = ""): string {
  const pattern = suffix ? new RegExp(`^/mcp/servers/([^/]+)${suffix}$`) : /^\/mcp\/servers\/([^/]+)$/;
  const key = pathname.match(pattern)?.[1];
  if (!key) throw new NotFoundError("mcp server", pathname);
  const decoded = decodeURIComponent(key);
  if (!UUID_OR_SLUG_REGEX.test(decoded)) throw new ValidationError("Invalid MCP server id");
  return decoded;
}

function normalizeInstallationId(pathname: string, suffix = ""): string {
  const pattern = suffix
    ? new RegExp(`^/mcp/installations/([a-f0-9-]{36})${suffix}$`, "i")
    : /^\/mcp\/installations\/([a-f0-9-]{36})$/i;
  const id = pathname.match(pattern)?.[1];
  if (!id || !isValidUUID(id)) throw new NotFoundError("mcp installation", pathname);
  return id;
}

function normalizeSecretKey(pathname: string): { installationId: string; key: string } {
  const match = pathname.match(/^\/mcp\/installations\/([a-f0-9-]{36})\/secrets\/([^/]+)$/i);
  const installationId = match?.[1];
  const key = match?.[2] ? decodeURIComponent(match[2]) : null;
  if (!installationId || !isValidUUID(installationId) || !key || !SECRET_KEY_REGEX.test(key)) {
    throw new ValidationError("Invalid MCP secret key");
  }
  return { installationId, key };
}

function parseSort(value: string | null): McpSort {
  if (!value) return "popular";
  if (value === "popular" || value === "recently_updated" || value === "risk") return value;
  throw new ValidationError("Invalid MCP tool sort");
}

function sortSql(sort: McpSort): string {
  switch (sort) {
    case "popular":
      return "COALESCE(stats.active_installs, 0) DESC, COALESCE(stats.total_calls, 0) DESC, ms.display_name ASC";
    case "recently_updated":
      return "ms.updated_at DESC, ms.display_name ASC";
    case "risk":
      return `CASE msv.risk_level WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, ms.display_name ASC`;
  }
}

/**
 * Scopes a `visibility = 'private'` (personal) server may be bound to. Listed as
 * an admit-list so a future scope type fails closed instead of leaking the app.
 */
const PRIVATE_BINDABLE_SCOPES = new Set<BindableScopeType>(["user", "task"]);

/** Binding scopes a caller may name over the API. */
type BindableScopeType = "team" | "project" | "task" | "user";

interface BindingScope {
  scopeType: BindableScopeType;
  scopeId: string | null;
}

function isBindableScopeType(value: unknown): value is BindableScopeType {
  return value === "team" || value === "project" || value === "task" || value === "user";
}

function bindingScope(scopeType: unknown, scopeId: unknown): BindingScope {
  if (!isBindableScopeType(scopeType)) {
    throw new ValidationError("scope_type must be team, project, task, or user");
  }
  if (scopeType === "team") return { scopeType, scopeId: null };
  if (typeof scopeId !== "string" || !isValidUUID(scopeId)) throw new ValidationError("scope_id must be a valid UUID");
  return { scopeType, scopeId };
}

function parseBindingBody(body: unknown): BindingScope {
  if (!body || typeof body !== "object") throw new ValidationError("body must be a JSON object");
  const raw = body as Record<string, unknown>;
  const scopeId =
    raw.scope_id ??
    raw.scopeId ??
    raw.task_id ??
    raw.taskId ??
    raw.project_id ??
    raw.projectId ??
    raw.user_id ??
    raw.userId ??
    null;
  return bindingScope(raw.scope_type ?? raw.scopeType, scopeId);
}

function parseBindingScope(url: URL): BindingScope {
  return bindingScope(url.searchParams.get("scope_type"), url.searchParams.get("scope_id"));
}

/**
 * A personal binding is the acting user's own: any authenticated team member may
 * bind one, but only for themselves. Binding on someone else's behalf is refused
 * rather than silently rewritten to the caller.
 */
function requireOwnPersonalScope(scopeId: string | null, ctx: AuthContext): void {
  if (!ctx.teamId) throw new ForbiddenError("You must belong to a team to manage Agent Tools");
  if (scopeId !== ctx.userId) throw new ForbiddenError("A personal Agent Tool can only be bound to your own account");
}

async function getReadableServer(pool: PgPool, key: string, ctx: AuthContext): Promise<McpServerRow> {
  const result = await pool.query<McpServerRow>(
    `${serverSelectSql()}
     WHERE (ms.id::text = $3 OR ms.slug = $3)
     LIMIT 1`,
    [ctx.teamId, ctx.userId, key],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError("mcp server", key);
  if (!canReadServer(row, ctx)) throw new ForbiddenError("You do not have access to this Agent Tool");
  return row;
}

async function getInstallation(pool: PgPool, installationId: string, ctx: AuthContext): Promise<McpInstallationRow> {
  const result = await pool.query<McpInstallationRow>(
    `SELECT ${MCP_INSTALLATION_COLUMNS}
     FROM mcp_installations
     WHERE id = $1 AND team_id = $2`,
    [installationId, ctx.teamId],
  );
  const installation = result.rows[0];
  if (!installation) throw new NotFoundError("mcp installation", installationId);
  return installation;
}

class SavedKeyUnreadableError extends Error {
  constructor() {
    super("Couldn't read this app's saved key. Re-enter the API key.");
  }
}

export function createMcpRoutes({
  pool,
  probeRemote = probeRemoteMcpEndpoint,
  dnsLookup,
  customServerRateLimiter,
}: {
  pool: PgPool;
  probeRemote?: RemoteMcpProbe;
  dnsLookup?: DnsLookup;
  /** Bounds outbound probes started by custom-server registration. */
  customServerRateLimiter?: RateLimiter;
}) {
  async function listServers(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const params: unknown[] = [ctx.teamId];
    const where: string[] = [
      `(
        (ms.visibility = 'hidden' AND $3::boolean AND ms.status <> 'disabled')
        OR (
          ms.visibility <> 'hidden'
          AND ms.status <> 'disabled'
          AND (
            ms.visibility IN ('public', 'community')
            OR ms.owner_team_id = $1
            OR ms.created_by = $2
          )
        )
      )`,
    ];
    params.push(ctx.userId);
    params.push(ctx.userRole === "admin");
    // A `private` server is one person's personal app: teammates never see it in
    // the library, even though it lives under their team for billing/cleanup.
    where.push(`(ms.visibility <> 'private' OR ms.created_by = $2)`);

    const search = url.searchParams.get("q")?.trim();
    if (search) {
      params.push(`%${search}%`);
      where.push(
        `(ms.display_name ILIKE $${params.length} OR ms.description ILIKE $${params.length} OR ms.slug ILIKE $${params.length})`,
      );
    }

    const category = url.searchParams.get("category")?.trim();
    if (category && category !== "all") {
      params.push(category);
      where.push(`ms.category = $${params.length}`);
    }

    const sourceKind = url.searchParams.get("source_kind");
    if (sourceKind && sourceKind !== "all") {
      if (!["system", "verified_remote", "verified_proxy", "external_registry", "team_private"].includes(sourceKind)) {
        throw new ValidationError("Invalid MCP source kind");
      }
      params.push(sourceKind);
      where.push(`ms.source_kind = $${params.length}`);
    }

    if (url.searchParams.get("installed") === "true") where.push("mi.id IS NOT NULL");
    if (url.searchParams.get("connected") === "true") where.push("mi.status = 'configured'");

    const result = await pool.query<McpServerRow>(
      `${serverSelectSql()}
       WHERE ${where.join(" AND ")}
       ORDER BY ${sortSql(parseSort(url.searchParams.get("sort")))}
       LIMIT 200`,
      params,
    );
    return jsonResponse({ servers: result.rows.map(toServerResponse) });
  }

  async function getServer(req: Request, ctx: AuthContext): Promise<Response> {
    const key = normalizeServerKey(new URL(req.url).pathname);
    return jsonResponse({ server: toServerResponse(await getReadableServer(pool, key, ctx)) });
  }

  async function installServer(req: Request, ctx: AuthContext): Promise<Response> {
    requireTeamAdmin(ctx);
    const key = normalizeServerKey(new URL(req.url).pathname, "/installations");
    const server = await getReadableServer(pool, key, ctx);
    if (server.status !== "active") throw new ValidationError("Only active Agent Tools can be installed");
    if (server.source_kind === "system") {
      throw new ValidationError("Built-in Agent Tools are managed by Awesomic and cannot be installed");
    }
    if (server.validation_status !== "passed") {
      throw new ValidationError("Only validated Agent Tools can be installed");
    }
    if (
      server.transport_kind !== "streamable_http" &&
      server.transport_kind !== "somic_gateway" &&
      server.transport_kind !== "workspace_local"
    ) {
      throw new ValidationError("This Agent Tool transport is not supported for installation");
    }
    if (!server.latest_version_id) throw new ValidationError("Agent Tool has no installable version");

    // Insert as needs_config and let recomputeMcpInstallationStatus decide: a tool
    // with no required secrets becomes `configured` immediately, one that needs
    // secrets stays needs_config until they are stored. (ON CONFLICT only adopts
    // this status when re-installing a previously revoked tool.)
    const defaultStatus: McpInstallationStatus = "needs_config";
    const body = await readJsonBody<unknown>(req).catch(() => ({}));
    const settings = safeObject((body as Record<string, unknown> | null)?.settings);
    const installResult = await pool.query<McpInstallationRow>(
      `INSERT INTO mcp_installations (
         team_id,
         server_id,
         version_id,
         installed_by,
         status,
         settings
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       ON CONFLICT (team_id, server_id) DO UPDATE SET
         version_id = EXCLUDED.version_id,
         installed_by = EXCLUDED.installed_by,
         status = CASE
           WHEN mcp_installations.status = 'revoked' THEN EXCLUDED.status
           ELSE mcp_installations.status
         END,
         settings = EXCLUDED.settings
       RETURNING ${MCP_INSTALLATION_COLUMNS}`,
      [ctx.teamId, server.id, server.latest_version_id, ctx.userId, defaultStatus, JSON.stringify(settings)],
    );
    const installation = installResult.rows[0];
    if (!installation) throw new Error("Failed to install Agent Tool");
    installation.status = (await recomputeMcpInstallationStatus(pool, installation.id)) ?? installation.status;
    await refreshInstallStats(pool, server.id);
    return jsonResponse(
      {
        installation: toInstallationResponse(installation),
        server: toServerResponse(await getReadableServer(pool, server.id, ctx)),
      },
      201,
    );
  }

  async function listInstallations(_req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.teamId) throw new ForbiddenError("You must belong to a team to view Agent Tools");
    // A teammate's personal app stays out of the list, exactly as `canReadServer` hides its server.
    const result = await pool.query<McpInstallationRow>(
      `SELECT ${MCP_INSTALLATION_COLUMNS}
       FROM mcp_installations
       WHERE team_id = $1 AND status <> 'revoked'
         AND ($3 OR NOT EXISTS (
           SELECT 1 FROM mcp_servers ms
            WHERE ms.id = mcp_installations.server_id
              AND ms.visibility = 'private'
              AND ms.created_by IS DISTINCT FROM $2
         ))
       ORDER BY updated_at DESC`,
      [ctx.teamId, ctx.userId, ctx.userRole === "admin"],
    );
    return jsonResponse({ installations: result.rows.map(toInstallationResponse) });
  }

  async function testInstallation(req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.teamId) throw new ForbiddenError("You must belong to a team to manage Agent Tools");
    const installationId = normalizeInstallationId(new URL(req.url).pathname, "/test");
    await requireInstallationManager(pool, installationId, ctx);
    const installation = await getInstallation(pool, installationId, ctx);
    const serverResult = await pool.query<{
      slug: string;
      validation_status: McpValidationStatus;
      endpoint_url: string | null;
      source_url: string | null;
      source_kind: McpSourceKind;
      registry_metadata: unknown;
      secret_schema: unknown;
      tool_manifest: unknown;
      transport_kind: McpTransportKind | null;
      risk_level: McpRiskLevel | null;
    }>(
      `SELECT ms.slug, ms.source_kind, ms.source_url, msv.validation_status, msv.transport_kind, msv.endpoint_url, msv.registry_metadata, msv.secret_schema, msv.tool_manifest, msv.risk_level
         FROM mcp_installations mi
         JOIN mcp_servers ms ON ms.id = mi.server_id
         JOIN mcp_server_versions msv ON msv.id = mi.version_id
        WHERE mi.id = $1 AND mi.team_id = $2`,
      [installation.id, ctx.teamId],
    );
    const server = serverResult.rows[0];
    if (!server) throw new NotFoundError("mcp installation", installationId);

    let health: McpHealthStatus = "healthy";
    let code: string | null = null;
    let message: string | null = null;
    // A custom OAuth app is tested with the caller's own sign-in: the result is theirs,
    // not the app's health every teammate sees.
    const perPerson = server.source_kind === "team_private" && hasPerPersonOAuth(server.secret_schema);
    if (server.validation_status !== "passed") {
      health = "failed";
      code = "validation_not_passed";
      message = "This tool is visible in the library but is not approved for runtime use yet.";
    } else if (server.transport_kind === "workspace_local") {
      message = "Workspace-local capability; no remote endpoint is required.";
    } else if (server.slug === "figma") {
      const settings = safeObject(installation.settings);
      const connectedLabel =
        typeof settings.connected_by_label === "string" && settings.connected_by_label.trim()
          ? settings.connected_by_label.trim()
          : typeof settings.figma_user_handle === "string" && settings.figma_user_handle.trim()
            ? `@${settings.figma_user_handle.trim()}`
            : null;
      message = connectedLabel ? `Figma OAuth connected as ${connectedLabel}` : "Figma OAuth connected";
    } else if (server.endpoint_url) {
      const manifest = parseMcpToolManifest(server.tool_manifest, `${server.slug}.tool_manifest`);
      if (remoteMcpRequiresGateway(server, manifest)) {
        health = "failed";
        code = "gateway_required";
        message = "This Agent Tool requires an Awesomic OAuth connector or gateway before it can be tested or enabled.";
      } else {
        const egress = validateRemoteMcpUrl(server.endpoint_url);
        if (!egress.ok) {
          health = "failed";
          code = egress.reason ?? "egress_blocked";
          message = "The MCP endpoint did not pass Awesomic egress policy.";
        } else {
          try {
            const secrets =
              (await loadDecryptedInstallationSecrets(pool, [installation.id])).get(installation.id) ?? {};
            // A custom OAuth app has no shared key: it is tested with the caller's own
            // sign-in, exactly as a turn they start would send it (so a due refresh happens
            // here too, and a grant the provider revoked is dropped like at turn start).
            if (perPerson) {
              const bearer = await resolveCustomMcpUserBearer({
                pool,
                installationId: installation.id,
                actingUserId: ctx.userId,
                personalAuthorId: ctx.userId,
                endpointUrl: server.endpoint_url,
              });
              if (!bearer) {
                return jsonResponse({
                  installation: toInstallationResponse(installation),
                  ok: false,
                  error_code: "needs_sign_in",
                  message: "Sign in to this app first: Test connection checks it with your own sign-in.",
                });
              }
              secrets[CUSTOM_MCP_USER_OAUTH_SECRET_KEY] = bearer.accessToken;
            }
            // A stored key that no longer decrypts is skipped by the loader;
            // probing without it would blame the server for our unreadable copy.
            // A custom app declares its key only when one was saved, so every
            // declared key must be readable; catalog apps need their required ones.
            const expectedKeys =
              server.source_kind === "team_private"
                ? Object.keys(safeObject(server.secret_schema))
                : requiredSecretKeys(server.secret_schema);
            if (expectedKeys.some((key) => !secrets[key])) {
              throw new SavedKeyUnreadableError();
            }
            const headers = buildMcpAuthHeaders(server.secret_schema, secrets);
            const probe = await probeRemote(server.endpoint_url, headers);
            const expectedToolNames = manifest.map((tool) => tool.name).sort((a, b) => a.localeCompare(b));
            // A custom app stored only the tools it keeps, so its live list is cut the same way.
            const liveToolNames =
              server.source_kind === "team_private" ? keptCustomMcpToolNames(probe.toolNames) : probe.toolNames;
            // Remote providers may expose more tools than Awesomic approves; runtime attach still gates on this manifest subset.
            if (
              !mcpToolNamesMatch(liveToolNames, expectedToolNames, {
                allowSuperset: allowsRemoteManifestSuperset(server.registry_metadata),
              })
            ) {
              health = "failed";
              code = "manifest_mismatch";
              message = "The MCP endpoint no longer matches the approved tool manifest.";
            }
          } catch (err) {
            health = "failed";
            code = "connect_failed";
            message =
              err instanceof RemoteMcpProbeError || err instanceof SavedKeyUnreadableError
                ? err.message
                : REMOTE_MCP_PROBE_FAILURE_MESSAGES.failed;
          }
        }
      }
    }

    if (perPerson) {
      return jsonResponse({
        installation: toInstallationResponse(installation),
        ok: health === "healthy",
        error_code: code,
        message,
      });
    }
    const updated = await pool.query<McpInstallationRow>(
      `UPDATE mcp_installations
          SET health_status = $1,
              last_checked_at = now(),
              last_error_code = $2,
              last_error_message = $3
        WHERE id = $4 AND team_id = $5
        RETURNING ${MCP_INSTALLATION_COLUMNS}`,
      [health, code, message, installation.id, ctx.teamId],
    );
    return jsonResponse({
      installation: toInstallationResponse(updated.rows[0] ?? installation),
      ok: health === "healthy",
      error_code: code,
      message,
    });
  }

  async function putSecret(req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.teamId) throw new ForbiddenError("You must belong to a team to manage Agent Tools");
    if (!isTeamSecretCryptoConfigured()) {
      throw new ValidationError("SOMIC_SECRET_ENC_KEY is not configured, so Agent Tool secrets cannot be stored");
    }
    const { installationId, key } = normalizeSecretKey(new URL(req.url).pathname);
    await requireInstallationManager(pool, installationId, ctx);
    const installation = await getInstallation(pool, installationId, ctx);
    const body = await readJsonBody<unknown>(req);
    if (!body || typeof body !== "object" || typeof (body as Record<string, unknown>).value !== "string") {
      throw new ValidationError("Secret value is required");
    }
    const value = (body as { value: string }).value;
    if (!value) throw new ValidationError("Secret value is required");
    const { last4 } = await storeInstallationSecret(pool, {
      installationId: installation.id,
      secretKey: key,
      value,
      userId: ctx.userId,
    });
    // Status now follows from "are all required secrets present?" — storing one
    // of several still leaves it needs_config until the rest arrive.
    await recomputeMcpInstallationStatus(pool, installation.id);
    const updated = await clearInstallationHealth(pool, installation.id, ctx.teamId);
    return jsonResponse({
      installation: toInstallationResponse(updated ?? installation),
      secret: { key, configured: true, last4 },
    });
  }

  async function deleteSecret(req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.teamId) throw new ForbiddenError("You must belong to a team to manage Agent Tools");
    const { installationId, key } = normalizeSecretKey(new URL(req.url).pathname);
    await requireInstallationManager(pool, installationId, ctx);
    const installation = await getInstallation(pool, installationId, ctx);
    await pool.query(`DELETE FROM mcp_installation_secrets WHERE installation_id = $1 AND secret_key = $2`, [
      installation.id,
      key,
    ]);
    // Removing a required secret drops the tool back to needs_config; removing a
    // non-required one leaves a configured tool configured.
    await recomputeMcpInstallationStatus(pool, installation.id);
    return jsonResponse({ secret: { key, configured: false, last4: null } });
  }

  async function bindInstallation(req: Request, ctx: AuthContext): Promise<Response> {
    const installationId = normalizeInstallationId(new URL(req.url).pathname, "/bindings");
    const installation = await getInstallation(pool, installationId, ctx);
    if (installation.status !== "configured") throw new ValidationError("Only configured Agent Tools can be enabled");
    const server = await getReadableServer(pool, installation.server_id, ctx);
    if (server.status !== "active") throw new ValidationError("Only active Agent Tools can be enabled");
    if (server.validation_status !== "passed") throw new ValidationError("Only validated Agent Tools can be enabled");

    const { scopeType, scopeId } = parseBindingBody(await readJsonBody<unknown>(req));
    if (server.visibility === "private" && !PRIVATE_BINDABLE_SCOPES.has(scopeType)) {
      throw new ValidationError("A personal Agent Tool can only be enabled for yourself");
    }
    if (scopeType === "team") requireTeamAdmin(ctx);
    if (scopeType === "user") requireOwnPersonalScope(scopeId, ctx);
    if (scopeType === "task" && scopeId) await requireTaskOwnerOrAdmin(pool, scopeId, ctx);
    if (scopeType === "project" && scopeId) await requireProjectEditorOrAdmin(pool, scopeId, ctx);
    const customApp = {
      createdBy: server.created_by,
      originScopeType: server.custom_scope_type,
      originScopeId: server.custom_scope_id,
    };
    if (server.source_kind === "team_private" && !(await canWriteCustomApp(pool, customApp, ctx))) {
      throw new ForbiddenError("Only this app's owner can enable it somewhere else");
    }

    const binding = await upsertMcpBinding(pool, {
      teamId: ctx.teamId,
      installationId: installation.id,
      serverId: installation.server_id,
      versionId: installation.version_id,
      scopeType,
      scopeId,
      activationMode: scopeType === "task" ? "auto" : "available",
      createdBy: ctx.userId,
    });
    await upsertMcpPermissionDefaults(pool, binding.id, server.tool_manifest);
    await refreshInstallStats(pool, server.id);
    return jsonResponse({ binding: toBindingResponse(binding), server: toServerResponse(server) }, 201);
  }

  async function unbindInstallation(req: Request, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const installationId = normalizeInstallationId(url.pathname, "/bindings");
    const installation = await getInstallation(pool, installationId, ctx);
    const server = await getReadableServer(pool, installation.server_id, ctx);
    const { scopeType, scopeId } = parseBindingScope(url);
    if (scopeType === "team") requireTeamAdmin(ctx);
    if (scopeType === "user") requireOwnPersonalScope(scopeId, ctx);
    if (scopeType === "task" && scopeId) await requireTaskOwnerOrAdmin(pool, scopeId, ctx);
    if (scopeType === "project" && scopeId) await requireProjectEditorOrAdmin(pool, scopeId, ctx);

    await pool.query(
      `UPDATE mcp_bindings
          SET enabled = FALSE
        WHERE team_id = $1 AND installation_id = $2 AND scope_type = $3
          AND scope_id IS NOT DISTINCT FROM $4`,
      [ctx.teamId, installation.id, scopeType, scopeId],
    );
    await refreshInstallStats(pool, server.id);
    return jsonResponse({ server: toServerResponse(server) });
  }

  async function getAvailability(req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.teamId) throw new ForbiddenError("You must belong to a team to view Agent Tools");
    const url = new URL(req.url);
    const params: unknown[] = [ctx.teamId, ctx.userId];
    const scopes = [
      "(mb.scope_type = 'team' AND mb.scope_id IS NULL)",
      "(mb.scope_type = 'user' AND mb.scope_id = $2)",
    ];
    const projectId = url.searchParams.get("project_id");
    const taskId = url.searchParams.get("task_id");
    if (projectId) {
      if (!isValidUUID(projectId)) throw new ValidationError("project_id must be a UUID");
      const projectRole = await authorizeProjectForActor(pool, projectId, ctx);
      if (!accessRoleAllows(projectRole, "view")) throw new NotFoundError("project", "not_found");
      params.push(projectId);
      scopes.push(`(mb.scope_type = 'project' AND mb.scope_id = $${params.length})`);
    }
    if (taskId) {
      if (!isValidUUID(taskId)) throw new ValidationError("task_id must be a UUID");
      await requireTaskViewer(pool, taskId, ctx);
      params.push(taskId);
      scopes.push(`(mb.scope_type = 'task' AND mb.scope_id = $${params.length})`);
    }
    const result = await pool.query<McpAvailabilityRow>(
      `SELECT
         mb.id::text,
         mb.team_id::text,
         mb.installation_id::text,
         mb.server_id::text,
         mb.version_id::text,
         mb.scope_type,
         mb.scope_id::text,
         mb.enabled,
         mb.priority,
         mb.activation_mode,
         mb.created_at::text,
         ms.slug,
         ms.display_name
       FROM mcp_bindings mb
       JOIN mcp_installations mi ON mi.id = mb.installation_id
       JOIN mcp_servers ms ON ms.id = mb.server_id
       JOIN mcp_server_versions msv ON msv.id = mb.version_id
      WHERE mb.team_id = $1
        AND mb.enabled = TRUE
        AND mi.status = 'configured'
        AND ms.status = 'active'
        AND msv.validation_status = 'passed'
        AND (${scopes.join(" OR ")})
      ORDER BY mb.priority DESC, mb.created_at ASC`,
      params,
    );
    return jsonResponse({ bindings: result.rows.map(toAvailabilityResponse) });
  }

  const customServerRoutes = createMcpCustomServerRoutes({
    pool,
    probeRemote,
    ...(dnsLookup ? { dnsLookup } : {}),
    ...(customServerRateLimiter ? { rateLimiter: customServerRateLimiter } : {}),
    getReadableServer: (key, ctx) => getReadableServer(pool, key, ctx),
    toServerResponse: (row) => toServerResponse(row as McpServerRow),
    toInstallationResponse,
    recomputeInstallationStatus: recomputeMcpInstallationStatus,
    refreshInstallStats,
  });

  return {
    ...customServerRoutes,
    listServers,
    getServer,
    installServer,
    listInstallations,
    testInstallation,
    putSecret,
    deleteSecret,
    bindInstallation,
    unbindInstallation,
    getAvailability,
  };
}

/**
 * Whether Test connection must stop at "needs a gateway". It asks the runtime's
 * own rule (`computeRequiresGateway`), so a custom app whose write tools attach
 * directly at runtime is probed here too instead of being failed as a catalog
 * tool.
 */
function remoteMcpRequiresGateway(
  server: {
    source_kind: McpSourceKind;
    transport_kind: McpTransportKind | null;
    secret_schema: unknown;
    risk_level?: McpRiskLevel | null;
  },
  manifest: ReturnType<typeof parseMcpToolManifest>,
): boolean {
  // A gateway transport is the thing to probe, and a workspace-local app has no
  // remote endpoint (the caller handles it before reaching here).
  if (server.transport_kind === "somic_gateway" || server.transport_kind === "workspace_local") return false;
  return computeRequiresGateway({
    sourceKind: server.source_kind === "team_private" ? "team_private" : "catalog",
    transportKind: server.transport_kind ?? "streamable_http",
    secretSchema: server.secret_schema,
    toolManifest: manifest,
    riskLevel: server.risk_level ?? "low",
  });
}

async function refreshInstallStats(pool: McpQueryable, serverId: string): Promise<void> {
  await pool.query(
    `INSERT INTO mcp_stats (server_id, total_installs, active_installs)
     VALUES ($1, 1, 1)
     ON CONFLICT (server_id) DO UPDATE SET
       total_installs = (
         SELECT COUNT(*)::int
           FROM mcp_installations
          WHERE server_id = $1
            AND status <> 'revoked'
       ),
       active_installs = (
         SELECT COUNT(*)::int
           FROM mcp_installations
          WHERE server_id = $1
            AND status = 'configured'
       )`,
    [serverId],
  );
}

function safeObject(raw: unknown): Record<string, unknown> {
  const value = tryParseJson(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function safeArray(raw: unknown): unknown[] {
  const value = tryParseJson(raw);
  return Array.isArray(value) ? value : [];
}

function allowsRemoteManifestSuperset(raw: unknown): boolean {
  return safeObject(raw).allow_manifest_superset === true;
}

function tryParseJson(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
