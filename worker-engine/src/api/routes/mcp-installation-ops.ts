/**
 * Shared Agent Tool installation primitives.
 *
 * `mcp.ts` (catalog install/secret/bind routes) and `mcp-custom-servers.ts`
 * (user-authored servers) perform the same installation-level writes: store an
 * encrypted secret, clear health, upsert a binding, seed tool permissions. They
 * live here so both call one implementation and neither route module regrows.
 */

import { parseMcpToolManifest } from "@/agent/mcp-manifest.ts";
import { deriveMcpToolPermissions } from "@/agent/mcp-permissions.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  accessRoleAllows,
  deriveProjectAccessRole,
  effectiveCollaboratorSql,
  type ProjectDefaultAccess,
  type ProjectVisibility,
} from "@/projects/collaboration.ts";
import { parseViewerScope, viewerScopeSql } from "@/projects/viewer-scope.ts";
import { encryptTeamSecret, lastFourOfTeamSecret } from "@/secrets/team-secrets.ts";
import { ForbiddenError, NotFoundError } from "@/shared/index.ts";

/** Any pool or in-transaction client. */
export type McpQueryable = Pick<PgPool, "query">;

export type McpInstallationStatus = "needs_config" | "configured" | "disabled" | "quarantined" | "revoked";
export type McpHealthStatus = "unknown" | "healthy" | "degraded" | "failed";
export type McpBindingScopeType = "team" | "project" | "task" | "prompt" | "agent" | "user";

export interface McpInstallationRow {
  id: string;
  team_id: string;
  server_id: string;
  version_id: string;
  installed_by: string | null;
  status: McpInstallationStatus;
  settings: unknown;
  health_status: McpHealthStatus;
  last_checked_at: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface McpBindingRow {
  id: string;
  team_id: string;
  installation_id: string;
  server_id: string;
  version_id: string;
  scope_type: McpBindingScopeType;
  scope_id: string | null;
  enabled: boolean;
  priority: number;
  activation_mode: "available" | "auto" | "manual_only";
  created_at: string;
}

export interface McpBindingResponse {
  id: string;
  team_id: string;
  installation_id: string;
  server_id: string;
  version_id: string;
  scope_type: McpBindingRow["scope_type"];
  scope_id: string | null;
  enabled: boolean;
  priority: number;
  activation_mode: McpBindingRow["activation_mode"];
  created_at: string;
}

interface ProjectAccessRow {
  id: string;
  visibility: ProjectVisibility;
  default_access: ProjectDefaultAccess;
  created_by: string | null;
  viewer_scope: string;
}

/** Column list every installation read/write returns, kept identical across routes. */
export const MCP_INSTALLATION_COLUMNS = `id::text,
  team_id::text,
  server_id::text,
  version_id::text,
  installed_by::text,
  status,
  settings,
  health_status,
  last_checked_at::text,
  last_error_code,
  last_error_message,
  created_at::text,
  updated_at::text`;

const MCP_BINDING_COLUMNS = `id::text,
  team_id::text,
  installation_id::text,
  server_id::text,
  version_id::text,
  scope_type,
  scope_id::text,
  enabled,
  priority,
  activation_mode,
  created_at::text`;

export function isTeamAdmin(ctx: AuthContext): boolean {
  if (!ctx.teamId) return false;
  return ctx.userRole === "admin" || ctx.teamRole === "owner" || ctx.teamRole === "admin";
}

export function requireTeamAdmin(ctx: AuthContext): void {
  if (!ctx.teamId) throw new ForbiddenError("You must belong to a team to manage Agent Tools");
  if (isTeamAdmin(ctx)) return;
  throw new ForbiddenError("Team admin access is required to manage Agent Tools");
}

/** Project membership is not disclosed: a project the caller cannot edit reads as missing. */
export async function requireProjectEditorOrAdmin(pool: PgPool, projectId: string, ctx: AuthContext): Promise<void> {
  await requireProjectCapability(pool, projectId, ctx, "edit");
}

/** Any collaborator may read; a project the caller cannot see reads as missing. */
export async function requireProjectReader(pool: PgPool, projectId: string, ctx: AuthContext): Promise<void> {
  await requireProjectCapability(pool, projectId, ctx, "view");
}

async function requireProjectCapability(
  pool: PgPool,
  projectId: string,
  ctx: AuthContext,
  capability: "view" | "edit",
): Promise<void> {
  if (!ctx.teamId) throw new NotFoundError("project", "not_found");
  const projectResult = await pool.query<ProjectAccessRow>(
    `SELECT id::text, visibility, default_access, created_by::text,
            ${viewerScopeSql("$2", "$3")} AS viewer_scope
       FROM projects
      WHERE id = $1 AND team_id = $2 AND status = 'active'`,
    [projectId, ctx.teamId, ctx.userId || null],
  );
  const project = projectResult.rows[0];
  if (!project) throw new NotFoundError("project", "not_found");
  if (ctx.userRole === "admin") return;

  const collaboratorResult = await pool.query<{ role: "editor" | "viewer" }>(
    `SELECT pc.role
       FROM project_collaborators pc
      WHERE pc.project_id = $1 AND pc.user_id = $2 AND ${effectiveCollaboratorSql("pc", "$2")}`,
    [projectId, ctx.userId],
  );
  const projectRole = deriveProjectAccessRole(
    {
      createdBy: project.created_by,
      visibility: project.visibility,
      defaultAccess: project.default_access,
      collaboratorRole: collaboratorResult.rows[0]?.role ?? null,
      isTeamMember: true,
      hasProjectTeamMembership: true,
      hasTaskAsCreator: false,
      viewerScope: parseViewerScope(project.viewer_scope),
    },
    ctx,
  );
  if (projectRole === "none" || !accessRoleAllows(projectRole, capability)) {
    throw new NotFoundError("project", "not_found");
  }
}

/**
 * Select the scope a custom app was registered at — its origin — for one
 * installation. Registration writes the server and its binding in one
 * transaction, so they share `now()`; a binding added later is newer and never
 * becomes the origin, even after the origin binding is gone (its project was
 * deleted). Such an app has no origin, and only a team admin may manage it.
 * `enabled` is ignored: switching an app off does not change where it came from.
 * The client's scope badge and write/bind authorization share this fragment so
 * they cannot drift.
 */
export function customAppOriginSql(installationIdExpr: string, serverCreatedAtExpr: string): string {
  return `SELECT mb.scope_type, mb.scope_id::text
            FROM mcp_bindings mb
           WHERE mb.installation_id = ${installationIdExpr}
             AND mb.created_at <= ${serverCreatedAtExpr}
           ORDER BY mb.created_at, mb.id
           LIMIT 1`;
}

export interface CustomAppAuthority {
  createdBy: string | null;
  originScopeType: string | null;
  originScopeId: string | null;
}

/**
 * Edit, delete, rebind, test, or manage the key of a custom app: a team admin,
 * or whoever the origin names — the creator of a personal app, a current editor
 * of the origin project. Authorship alone grants nothing beyond a personal app,
 * so a creator removed from the origin project cannot carry the app (and the
 * key its editors now hold) elsewhere. A team app, or one with no origin, is
 * admin-only. Bindings added later grant nothing.
 */
export async function canWriteCustomApp(pool: PgPool, app: CustomAppAuthority, ctx: AuthContext): Promise<boolean> {
  if (isTeamAdmin(ctx)) return true;
  switch (app.originScopeType) {
    case "user":
      return app.createdBy !== null && app.createdBy === ctx.userId;
    case "project":
      return app.originScopeId !== null && (await isProjectEditor(pool, app.originScopeId, ctx));
    default:
      // `team` and every other or missing origin: admins only, so a new scope fails closed.
      return false;
  }
}

/** The fields that decide who may manage one installation. */
interface InstallationAuthority {
  source_kind: string;
  visibility: string;
  created_by: string | null;
  origin_scope_type: string | null;
  origin_scope_id: string | null;
}

/**
 * Managing one installation (its key, its connection test). A team admin may
 * always; anyone else is checked before the installation is even looked up, so
 * a catalog app stays a 403 for non-admins whether or not the id exists. A
 * custom app follows its origin exactly as edit does (`canWriteCustomApp`), and
 * someone else's personal app reads as missing.
 */
export async function requireInstallationManager(
  pool: PgPool,
  installationId: string,
  ctx: AuthContext,
): Promise<void> {
  if (isTeamAdmin(ctx)) return;
  const result = await pool.query<InstallationAuthority>(
    `SELECT ms.source_kind, ms.visibility, ms.created_by::text,
            origin.scope_type AS origin_scope_type, origin.scope_id AS origin_scope_id
       FROM mcp_installations mi
       JOIN mcp_servers ms ON ms.id = mi.server_id
       LEFT JOIN LATERAL (${customAppOriginSql("mi.id", "ms.created_at")}) origin ON TRUE
      WHERE mi.id = $1 AND mi.team_id = $2`,
    [installationId, ctx.teamId],
  );
  const app = result.rows[0];
  if (app?.source_kind !== "team_private") {
    requireTeamAdmin(ctx);
    return;
  }
  if (app.visibility === "private" && app.created_by !== ctx.userId) {
    throw new NotFoundError("mcp installation", installationId);
  }
  const authority = {
    createdBy: app.created_by,
    originScopeType: app.origin_scope_type,
    originScopeId: app.origin_scope_id,
  };
  if (!(await canWriteCustomApp(pool, authority, ctx))) {
    throw new ForbiddenError("You do not have access to manage this custom Agent Tool");
  }
}

async function isProjectEditor(pool: PgPool, projectId: string, ctx: AuthContext): Promise<boolean> {
  return requireProjectEditorOrAdmin(pool, projectId, ctx).then(
    () => true,
    (error: unknown) => {
      // Only an access denial means "no"; a failed query is not a 403.
      if (error instanceof NotFoundError || error instanceof ForbiddenError) return false;
      throw error;
    },
  );
}

/** Encrypt and upsert one installation secret. Callers must check crypto configuration first. */
export async function storeInstallationSecret(
  queryable: McpQueryable,
  input: { installationId: string; secretKey: string; value: string; userId: string },
): Promise<{ last4: string }> {
  const last4 = lastFourOfTeamSecret(input.value);
  await queryable.query(
    `INSERT INTO mcp_installation_secrets (
       installation_id,
       secret_key,
       ciphertext,
       last4,
       rotated_at,
       created_by
     )
     VALUES ($1, $2, $3, $4, now(), $5)
     ON CONFLICT (installation_id, secret_key) DO UPDATE SET
       ciphertext = EXCLUDED.ciphertext,
       last4 = EXCLUDED.last4,
       rotated_at = now(),
       created_by = EXCLUDED.created_by`,
    [input.installationId, input.secretKey, encryptTeamSecret(input.value), last4, input.userId],
  );
  return { last4 };
}

/** A configuration change invalidates the last health probe rather than keeping a stale verdict. */
export async function clearInstallationHealth(
  queryable: McpQueryable,
  installationId: string,
  teamId: string | null,
): Promise<McpInstallationRow | null> {
  const result = await queryable.query<McpInstallationRow>(
    `UPDATE mcp_installations
        SET health_status = 'unknown',
            last_error_code = NULL,
            last_error_message = NULL
      WHERE id = $1 AND team_id = $2
      RETURNING ${MCP_INSTALLATION_COLUMNS}`,
    [installationId, teamId],
  );
  return result.rows[0] ?? null;
}

/**
 * Move an installation and every binding it already has onto a new version.
 * Bindings carry their own `version_id`, so leaving them behind would keep the
 * runtime resolving the superseded manifest after an update.
 */
/**
 * Point an installation and its bindings at a just-probed version. Its only
 * caller (a custom-app edit) runs after a successful probe, so health is
 * recorded as healthy now, exactly as Test connection would.
 */
export async function moveInstallationToVersion(
  queryable: McpQueryable,
  installationId: string,
  versionId: string,
): Promise<void> {
  await queryable.query(
    `UPDATE mcp_installations
        SET version_id = $2, health_status = 'healthy', last_checked_at = now(),
            last_error_code = NULL, last_error_message = NULL
      WHERE id = $1`,
    [installationId, versionId],
  );
  await queryable.query(`UPDATE mcp_bindings SET version_id = $2 WHERE installation_id = $1`, [
    installationId,
    versionId,
  ]);
}

export async function upsertMcpBinding(
  queryable: McpQueryable,
  input: {
    teamId: string | null;
    installationId: string;
    serverId: string;
    versionId: string;
    scopeType: McpBindingScopeType;
    scopeId: string | null;
    activationMode: McpBindingRow["activation_mode"];
    createdBy: string;
  },
): Promise<McpBindingRow> {
  const result = await queryable.query<McpBindingRow>(
    `INSERT INTO mcp_bindings (
       team_id,
       installation_id,
       server_id,
       version_id,
       scope_type,
       scope_id,
       enabled,
       priority,
       activation_mode,
       settings,
       created_by
     )
     VALUES ($1, $2, $3, $4, $5, $6, TRUE, 100, $7, '{}'::jsonb, $8)
     ON CONFLICT (
       team_id,
       scope_type,
       COALESCE(scope_id, '00000000-0000-0000-0000-000000000000'::uuid),
       installation_id
     )
     DO UPDATE SET
       enabled = TRUE,
       version_id = EXCLUDED.version_id,
       activation_mode = EXCLUDED.activation_mode,
       created_by = EXCLUDED.created_by
     RETURNING ${MCP_BINDING_COLUMNS}`,
    [
      input.teamId,
      input.installationId,
      input.serverId,
      input.versionId,
      input.scopeType,
      input.scopeId,
      input.activationMode,
      input.createdBy,
    ],
  );
  const binding = result.rows[0];
  if (!binding) throw new Error("Failed to bind Agent Tool");
  return binding;
}

export async function upsertMcpPermissionDefaults(
  queryable: McpQueryable,
  bindingId: string,
  rawManifest: unknown,
): Promise<void> {
  const permissions = deriveMcpToolPermissions(parseMcpToolManifest(rawManifest));
  if (permissions.length === 0) return;
  const values: string[] = [];
  const params: unknown[] = [];
  permissions.forEach((permission, index) => {
    const base = index * 4;
    values.push(`($${base + 1}::uuid, $${base + 2}, $${base + 3}, $${base + 4})`);
    params.push(bindingId, permission.toolName, permission.capabilityClass, permission.policy);
  });
  await queryable.query(
    `INSERT INTO mcp_tool_permissions (
       binding_id,
       tool_name,
       capability_class,
       policy
     )
     VALUES ${values.join(", ")}
     ON CONFLICT (binding_id, tool_name) DO UPDATE SET
       capability_class = EXCLUDED.capability_class,
       policy = EXCLUDED.policy`,
    params,
  );
}

export function toBindingResponse(row: McpBindingRow): McpBindingResponse {
  return {
    id: row.id,
    team_id: row.team_id,
    installation_id: row.installation_id,
    server_id: row.server_id,
    version_id: row.version_id,
    scope_type: row.scope_type,
    scope_id: row.scope_id,
    enabled: row.enabled,
    priority: row.priority,
    activation_mode: row.activation_mode,
    created_at: row.created_at,
  };
}
