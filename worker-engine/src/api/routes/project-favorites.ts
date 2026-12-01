import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  accessRoleAllows,
  authorizeProjectForActor,
  deriveProjectAccessRole,
  effectiveCollaboratorSql,
  legacyCreatorTaskExistsSql,
  type ProjectCollaboratorRole,
  type ProjectDefaultAccess,
  type ProjectVisibility,
  teamMembershipSql,
} from "@/projects/collaboration.ts";
import { parseViewerScope, viewerScopeSql } from "@/projects/viewer-scope.ts";
import { isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";

export const PROJECT_FAVORITES_IMPORT_MAX_IDS = 500;
const PROJECT_FAVORITES_IMPORT_MAX_BYTES = 64 * 1024;
const FAVORITE_PATH = /^\/projects\/([a-f0-9-]{36})\/favorite$/i;

interface FavoriteImportBody {
  project_ids: unknown;
}

interface Queryable {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
}

function projectIdFromFavoritePath(req: Request): string {
  const projectId = new URL(req.url).pathname.match(FAVORITE_PATH)?.[1];
  if (!projectId || !isValidUUID(projectId)) {
    throw new ValidationError("project_id must be a UUID");
  }
  return projectId;
}

export function parseFavoriteImportBody(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("request body must be an object");
  }
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "project_ids")) {
    throw new ValidationError("request body contains unsupported fields");
  }
  const projectIds = (record as unknown as FavoriteImportBody).project_ids;
  if (!Array.isArray(projectIds)) {
    throw new ValidationError("project_ids must be an array");
  }
  if (projectIds.length > PROJECT_FAVORITES_IMPORT_MAX_IDS) {
    throw new ValidationError(`project_ids may contain at most ${PROJECT_FAVORITES_IMPORT_MAX_IDS} entries`);
  }

  const unique = new Set<string>();
  for (const projectId of projectIds) {
    if (typeof projectId !== "string" || !isValidUUID(projectId)) {
      throw new ValidationError("project_ids entries must be UUIDs");
    }
    unique.add(projectId);
  }
  return [...unique];
}

interface ProjectPermissionRow extends Record<string, unknown> {
  project_id: string;
  team_id: string;
  status: string;
  visibility: ProjectVisibility;
  default_access: ProjectDefaultAccess;
  created_by: string | null;
  collaborator_role: ProjectCollaboratorRole | null;
  has_project_team_membership: boolean;
  has_task_as_creator: boolean;
  viewer_scope: string;
}

function canViewProject(row: ProjectPermissionRow, ctx: AuthContext): boolean {
  if (row.status !== "active") return false;
  const isTeamMember = ctx.teamId !== null && row.team_id === ctx.teamId;
  return accessRoleAllows(
    deriveProjectAccessRole(
      {
        createdBy: row.created_by,
        visibility: row.visibility,
        defaultAccess: row.default_access,
        collaboratorRole: row.collaborator_role,
        isTeamMember,
        hasProjectTeamMembership: row.has_project_team_membership,
        hasTaskAsCreator: !isTeamMember && row.has_task_as_creator,
        viewerScope: parseViewerScope(row.viewer_scope),
      },
      ctx,
    ),
    "view",
  );
}

async function loadProjectPermissionRows(
  db: Queryable,
  ctx: AuthContext,
  projectIds: readonly string[],
): Promise<ProjectPermissionRow[]> {
  if (projectIds.length === 0) return [];
  const result = await db.query<ProjectPermissionRow>(
    `SELECT p.id AS project_id,
            p.team_id,
            p.status,
            p.visibility,
            p.default_access,
            p.created_by,
            pc.role AS collaborator_role,
            ${teamMembershipSql("p.team_id", "$1")} AS has_project_team_membership,
            ${legacyCreatorTaskExistsSql("p.id", "$1")} AS has_task_as_creator,
            ${viewerScopeSql("p.team_id", "$1")} AS viewer_scope
       FROM projects p
       LEFT JOIN project_collaborators pc
         ON pc.project_id = p.id AND pc.user_id = $1 AND ${effectiveCollaboratorSql("pc", "$1")}
      WHERE p.id = ANY($2::uuid[])`,
    [ctx.userId, projectIds],
  );
  return result.rows;
}

async function listAuthorizedFavoriteIds(db: Queryable, ctx: AuthContext): Promise<string[]> {
  const result = await db.query<ProjectPermissionRow>(
    `SELECT p.id AS project_id,
            p.team_id,
            p.status,
            p.visibility,
            p.default_access,
            p.created_by,
            pc.role AS collaborator_role,
            ${teamMembershipSql("p.team_id", "$1")} AS has_project_team_membership,
            ${legacyCreatorTaskExistsSql("p.id", "$1")} AS has_task_as_creator,
            ${viewerScopeSql("p.team_id", "$1")} AS viewer_scope
       FROM project_favorites pf
       JOIN projects p ON p.id = pf.project_id
       LEFT JOIN project_collaborators pc
         ON pc.project_id = p.id AND pc.user_id = $1 AND ${effectiveCollaboratorSql("pc", "$1")}
      WHERE pf.user_id = $1
      ORDER BY pf.created_at ASC, p.id ASC`,
    [ctx.userId],
  );
  return result.rows.filter((row) => canViewProject(row, ctx)).map((row) => row.project_id);
}

export function createProjectFavoriteRoutes(pool: PgPool) {
  async function importFavorites(req: Request, ctx: AuthContext): Promise<Response> {
    const projectIds = parseFavoriteImportBody(
      await readJsonBody<unknown>(req, { maxBytes: PROJECT_FAVORITES_IMPORT_MAX_BYTES }),
    );

    if (projectIds.length === 0) {
      const marker = await pool.query<{ exists: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM project_favorite_imports WHERE user_id = $1) AS exists`,
        [ctx.userId],
      );
      return jsonResponse({
        favorite_project_ids: await listAuthorizedFavoriteIds(pool, ctx),
        import_claimed: marker.rows[0]?.exists === true,
      });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const authorizedRows = await loadProjectPermissionRows(client, ctx, projectIds);
      const authorizedProjectIds = authorizedRows
        .filter((row) => canViewProject(row, ctx))
        .map((row) => row.project_id);
      if (authorizedProjectIds.length === 0) {
        const marker = await client.query<{ exists: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM project_favorite_imports WHERE user_id = $1) AS exists`,
          [ctx.userId],
        );
        const favoriteProjectIds = await listAuthorizedFavoriteIds(client, ctx);
        await client.query("COMMIT");
        return jsonResponse({
          favorite_project_ids: favoriteProjectIds,
          import_claimed: marker.rows[0]?.exists === true,
        });
      }
      const claim = await client.query<{ user_id: string }>(
        `INSERT INTO project_favorite_imports (user_id)
         VALUES ($1)
         ON CONFLICT (user_id) DO NOTHING
         RETURNING user_id`,
        [ctx.userId],
      );
      if (claim.rows.length > 0) {
        await client.query(
          `INSERT INTO project_favorites (project_id, user_id)
           SELECT project_id, $2
             FROM unnest($1::uuid[]) AS project_id
           ON CONFLICT (project_id, user_id) DO NOTHING`,
          [authorizedProjectIds, ctx.userId],
        );
      }
      const favoriteProjectIds = await listAuthorizedFavoriteIds(client, ctx);
      await client.query("COMMIT");
      return jsonResponse({ favorite_project_ids: favoriteProjectIds, import_claimed: true });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function favoriteProject(req: Request, ctx: AuthContext): Promise<Response> {
    const projectId = projectIdFromFavoritePath(req);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if ((await authorizeProjectForActor(client as unknown as PgPool, projectId, ctx)) === "none") {
        throw new NotFoundError("project", "not_found");
      }
      await client.query(
        `INSERT INTO project_favorite_imports (user_id)
         VALUES ($1)
         ON CONFLICT (user_id) DO NOTHING`,
        [ctx.userId],
      );
      await client.query(
        `INSERT INTO project_favorites (project_id, user_id)
         VALUES ($1, $2)
         ON CONFLICT (project_id, user_id) DO NOTHING`,
        [projectId, ctx.userId],
      );
      await client.query("COMMIT");
      return jsonResponse({ project_id: projectId, is_favorite: true });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function unfavoriteProject(req: Request, ctx: AuthContext): Promise<Response> {
    const projectId = projectIdFromFavoritePath(req);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Intentionally omit an access lookup: DELETE is caller-scoped and non-enumerating.
      await client.query(
        `INSERT INTO project_favorite_imports (user_id)
         VALUES ($1)
         ON CONFLICT (user_id) DO NOTHING`,
        [ctx.userId],
      );
      await client.query(`DELETE FROM project_favorites WHERE project_id = $1 AND user_id = $2`, [
        projectId,
        ctx.userId,
      ]);
      await client.query("COMMIT");
      return jsonResponse({ project_id: projectId, is_favorite: false });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  return { favoriteProject, importFavorites, unfavoriteProject };
}
