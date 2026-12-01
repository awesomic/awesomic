import { appLogoPathSql } from "@/apps/app-wire.ts";
import type { PgPool } from "@/db/pool.ts";
import { canSeeTeammatesWork } from "@/projects/viewer-scope.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/errors.ts";
import { isValidUUID } from "@/shared/validation.ts";
import type { AuthContext } from "../middleware/auth.ts";
import { jsonResponse } from "../utils.ts";
import { isTeamAdmin, requireProjectEditorOrAdmin, requireProjectReader } from "./mcp-installation-ops.ts";

export const CONNECTED_PATH = "/connected";
type ConnectedScope = "user" | "project" | "team";

interface ConnectedRow {
  kind: "app" | "mcp" | "skill" | "prompt";
  id: string;
  ref: string;
  name: string;
  logo_url: string | null;
  scope_type: ConnectedScope;
  scope_id: string;
  owner_id: string | null;
  owner_name: string | null;
  mine: boolean;
  status: string;
  manage_kind: "app_scope" | "app_connection" | "skill_binding" | "mcp_binding";
  manage_id: string;
}

function wire(row: ConnectedRow, canManage: boolean) {
  const { owner_id, owner_name, manage_kind, manage_id, ...item } = row;
  return {
    ...item,
    owner: owner_id ? { id: owner_id, display_name: owner_name ?? "" } : null,
    manage: canManage ? { kind: manage_kind, id: manage_id } : null,
  };
}

function parseScope(req: Request): { scope: ConnectedScope; scopeId: string } {
  const url = new URL(req.url);
  const scope = url.searchParams.get("scope") ?? "user";
  if (scope !== "user" && scope !== "project" && scope !== "team") {
    throw new ValidationError("scope must be user, project or team");
  }
  const scopeId = url.searchParams.get("scope_id") ?? "";
  if (scope !== "user" && !isValidUUID(scopeId)) throw new ValidationError("scope_id must be a UUID");
  return { scope, scopeId };
}

export function createConnectedHandler(pool: PgPool) {
  return async (req: Request, ctx: AuthContext): Promise<Response> => {
    const { scope, scopeId } = parseScope(req);
    let sharedBindingsManageable = true;
    if (scope === "project") {
      await requireProjectReader(pool, scopeId, ctx);
      try {
        await requireProjectEditorOrAdmin(pool, scopeId, ctx);
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
        sharedBindingsManageable = false;
      }
    }
    if (scope === "team" && (!ctx.teamId || ctx.teamId !== scopeId)) {
      throw new ForbiddenError("You must belong to this team to view its connections");
    }
    // The team's apps carry its credentials and name who connected them; a member
    // whose team group sees only their own work does not get them.
    if (scope === "team" && !(await canSeeTeammatesWork(pool, scopeId, ctx))) {
      throw new ForbiddenError("Your group sees only your own work, not the team's connections");
    }
    if (scope === "team") sharedBindingsManageable = isTeamAdmin(ctx);
    const targetId = scope === "user" ? ctx.userId : scopeId;

    const apps = await pool.query<ConnectedRow>(
      scope === "user"
        ? `SELECT 'app'::text AS kind, c.id::text, c.toolkit AS ref, catalog.name,
                  ${appLogoPathSql("c.toolkit")} AS logo_url, 'user'::text AS scope_type,
                  c.user_id::text AS scope_id, u.id::text AS owner_id, u.name AS owner_name,
                  TRUE AS mine,
                  -- A paused sign-in stays listed so its owner can resume it.
                  CASE WHEN c.status = 'active' AND NOT c.enabled THEN 'paused' ELSE c.status END AS status,
                  'app_connection'::text AS manage_kind,
                  c.id::text AS manage_id
             FROM user_app_connections c
             JOIN app_catalog catalog ON catalog.toolkit = c.toolkit
             JOIN users u ON u.id = c.user_id
            WHERE c.user_id = $1 AND c.status IN ('active', 'expired')
            ORDER BY catalog.name`
        : `SELECT 'app'::text AS kind, c.id::text, c.toolkit AS ref, catalog.name,
                  ${appLogoPathSql("c.toolkit")} AS logo_url, s.scope_type,
                  s.scope_id::text, u.id::text AS owner_id, u.name AS owner_name,
                  TRUE AS mine, c.status, 'app_scope'::text AS manage_kind,
                  s.id::text AS manage_id
             FROM user_app_scopes s
             JOIN user_app_connections c
               ON c.id = s.connection_id AND c.user_id = s.user_id AND c.toolkit = s.toolkit
             JOIN app_catalog catalog ON catalog.toolkit = c.toolkit
             JOIN users u ON u.id = c.user_id
            WHERE s.user_id = $1 AND s.scope_type = $2 AND s.scope_id = $3
              AND c.status = 'active' AND c.enabled
            ORDER BY catalog.name`,
      scope === "user" ? [ctx.userId] : [ctx.userId, scope, targetId],
    );

    const mcp = await pool.query<ConnectedRow>(
      `SELECT 'mcp'::text AS kind, mb.id::text, ms.slug AS ref, ms.display_name AS name,
              NULL::text AS logo_url, $2::text AS scope_type, $3::uuid::text AS scope_id,
              creator.id::text AS owner_id, creator.name AS owner_name,
              (mb.created_by = $1) AS mine, mi.status, 'mcp_binding'::text AS manage_kind,
              mi.id::text AS manage_id
         FROM mcp_bindings mb
         JOIN mcp_installations mi ON mi.id = mb.installation_id
         JOIN mcp_servers ms ON ms.id = mb.server_id
         LEFT JOIN users creator ON creator.id = mb.created_by
        WHERE mb.enabled AND mb.scope_type = $2
          AND mb.team_id = $4
          AND (($2 = 'team' AND mb.team_id = $3 AND mb.scope_id IS NULL) OR ($2 <> 'team' AND mb.scope_id = $3))
          AND ($2 <> 'user' OR mb.scope_id = $1)
        ORDER BY ms.display_name`,
      [ctx.userId, scope, targetId, ctx.teamId],
    );

    const skills = await pool.query<ConnectedRow>(
      `SELECT CASE WHEN s.kind = 'prompt' THEN 'prompt' ELSE 'skill' END AS kind,
              sb.id::text, s.slug AS ref, s.name, NULL::text AS logo_url,
              $2::text AS scope_type, $3::uuid::text AS scope_id,
              creator.id::text AS owner_id, creator.name AS owner_name,
              (sb.created_by = $1) AS mine,
              CASE WHEN sb.enabled THEN 'connected' ELSE 'disabled' END AS status,
              'skill_binding'::text AS manage_kind, s.slug AS manage_id
         FROM skill_bindings sb
         JOIN skills s ON s.id = sb.skill_id
         LEFT JOIN users creator ON creator.id = sb.created_by
        WHERE sb.enabled AND sb.scope_type = $2
          AND sb.team_id = $4
          AND (($2 = 'team' AND sb.team_id = $3 AND sb.scope_id IS NULL) OR ($2 <> 'team' AND sb.scope_id = $3))
          AND ($2 <> 'user' OR sb.scope_id = $1)
        ORDER BY s.name`,
      [ctx.userId, scope, targetId, ctx.teamId],
    );

    return jsonResponse({
      items: [
        ...apps.rows.map((row) => wire(row, true)),
        ...mcp.rows.map((row) => wire(row, sharedBindingsManageable)),
        ...skills.rows.map((row) => wire(row, sharedBindingsManageable)),
      ],
    });
  };
}
