import { z } from "zod/v4";
import type { AuthContext } from "@/api/middleware/auth.ts";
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
  projectTeamMemberSql,
  teamMembershipSql,
} from "@/projects/collaboration.ts";
import { parseViewerScope, viewerScopeSql } from "@/projects/viewer-scope.ts";
import { CONNECT_PAGE_DEFAULT, CONNECT_PAGE_MAX, type ConnectPage, type ListProjectsInput } from "../contracts.ts";
import type { ConnectCursor } from "../cursor.ts";
import { type ProjectDto, projectDto } from "../dto.ts";
import { ConnectError, connectNotFound } from "../errors.ts";
import type { ExternalPrincipal } from "../principal.ts";

type ExternalActor = Pick<AuthContext, "userId" | "userRole" | "teamId" | "teamRole">;

type ProjectAccessRow = {
  id: string;
  team_id: string;
  name: string;
  slug: string;
  description: string | null;
  updated_at: string | Date;
  cursor_updated_at: string;
  visibility: ProjectVisibility;
  default_access: ProjectDefaultAccess;
  created_by: string | null;
  collaborator_role: ProjectCollaboratorRole | null;
  has_project_team_membership: boolean;
  has_task_as_creator: boolean;
  viewer_scope: string;
};

const projectPositionSchema = z.object({ updated_at: z.string().datetime(), id: z.string().uuid() }).strict();
const MAX_AUTHORIZED_PROJECT_IDS = 5_000;

export class ProjectsService {
  constructor(
    private readonly pool: PgPool,
    private readonly cursors: ConnectCursor,
  ) {}

  async listProjects(principal: ExternalPrincipal, input: ListProjectsInput): Promise<ConnectPage<ProjectDto>> {
    const actor = await loadExternalActor(this.pool, principal);
    const limit = Math.min(input.limit ?? CONNECT_PAGE_DEFAULT, CONNECT_PAGE_MAX);
    const filters = { query: input.query ?? null };
    let scanPosition = input.cursor
      ? this.cursors.decode(input.cursor, { principal, tool: "list_projects", filters }, projectPositionSchema)
      : undefined;
    const authorized: ProjectAccessRow[] = [];
    const batchLimit = Math.min(limit * 4 + 1, 251);

    while (authorized.length <= limit) {
      const rows = await loadProjectCandidates(this.pool, actor, {
        query: input.query,
        position: scanPosition,
        limit: batchLimit,
      });
      for (const row of rows) {
        if (projectRowAllowsView(row, actor)) authorized.push(row);
        if (authorized.length > limit) break;
      }
      if (authorized.length > limit || rows.length < batchLimit) break;
      const tail = rows.at(-1);
      if (!tail) break;
      scanPosition = { updated_at: tail.cursor_updated_at, id: tail.id };
    }

    const hasMore = authorized.length > limit;
    const retained = authorized.slice(0, limit);
    const tail = retained.at(-1);
    return {
      items: retained.map(projectDto),
      has_more: hasMore,
      next_cursor:
        hasMore && tail
          ? this.cursors.encode({
              principal,
              tool: "list_projects",
              filters,
              position: { updated_at: tail.cursor_updated_at, id: tail.id },
            })
          : null,
    };
  }
}

export async function loadExternalActor(pool: PgPool, principal: ExternalPrincipal): Promise<ExternalActor> {
  if (principal.teamId === null) {
    return { userId: principal.userId, userRole: "user", teamId: null, teamRole: null };
  }
  const membership = await pool.query<{ role: AuthContext["teamRole"] }>(
    "SELECT role FROM memberships WHERE user_id = $1 AND team_id = $2",
    [principal.userId, principal.teamId],
  );
  const teamRole = membership.rows[0]?.role ?? null;
  return {
    userId: principal.userId,
    userRole: "user",
    teamId: teamRole === null ? null : principal.teamId,
    teamRole,
  };
}

export async function authorizeExternalProject(
  pool: PgPool,
  principal: ExternalPrincipal,
  projectId: string,
  options: { includeInbox?: boolean } = {},
): Promise<void> {
  const project = await pool.query<{ kind: string }>(
    "SELECT kind FROM projects WHERE id = $1 AND status = 'active' AND ($2::boolean OR kind <> 'inbox')",
    [projectId, options.includeInbox === true],
  );
  if (!project.rows[0]) throw connectNotFound();
  const actor = await loadExternalActor(pool, principal);
  const role = await authorizeProjectForActor(pool, projectId, actor);
  if (!accessRoleAllows(role, "view")) throw connectNotFound();
}

export async function listAuthorizedProjectIds(
  pool: PgPool,
  principal: ExternalPrincipal,
  options: { includeInbox?: boolean } = {},
): Promise<string[]> {
  const actor = await loadExternalActor(pool, principal);
  const result = await pool.query<ProjectAccessRow>(
    `SELECT p.id::text
            ,p.team_id::text
            ,p.visibility
            ,p.default_access
            ,p.created_by::text
            ,pc.role AS collaborator_role
            ,${teamMembershipSql("p.team_id", "$1")} AS has_project_team_membership
            ,${legacyCreatorTaskExistsSql("p.id", "$1")} AS has_task_as_creator
            ,${viewerScopeSql("p.team_id", "$1")} AS viewer_scope
       FROM projects p
       LEFT JOIN project_collaborators pc
         ON pc.project_id = p.id AND pc.user_id = $1 AND ${effectiveCollaboratorSql("pc", "$1")}
      WHERE p.status = 'active'
        AND ($3::boolean OR p.kind <> 'inbox')
        AND ${projectTeamMemberSql("p.team_id", "$1", "$2::uuid")}
        AND (
          p.created_by = $1
          OR pc.user_id IS NOT NULL
          OR (
            $2::uuid IS NOT NULL
            AND p.team_id = $2
            -- Narrowed again per row by deriveProjectAccessRole (viewer scope included).
            AND ($4::boolean OR p.visibility = 'team' OR ${viewerScopeSql("p.team_id", "$1")} = 'all')
          )
          OR ${legacyCreatorTaskExistsSql("p.id", "$1")}
        )
      ORDER BY p.id
      LIMIT $5`,
    [
      actor.userId,
      actor.teamId,
      options.includeInbox === true,
      actor.teamRole === "owner" || actor.teamRole === "admin",
      MAX_AUTHORIZED_PROJECT_IDS + 1,
    ],
  );
  if (result.rows.length > MAX_AUTHORIZED_PROJECT_IDS) {
    throw new ConnectError(
      "content_too_large",
      `This account has more than ${MAX_AUTHORIZED_PROJECT_IDS.toLocaleString("en-US")} accessible projects. Narrow the request to one project.`,
    );
  }
  return result.rows.filter((row) => projectRowAllowsView(row, actor)).map((row) => row.id);
}

async function loadProjectCandidates(
  pool: PgPool,
  actor: ExternalActor,
  input: {
    query?: string;
    position?: { updated_at: string; id: string };
    limit: number;
  },
): Promise<ProjectAccessRow[]> {
  const query = input.query ? `%${escapeLike(input.query.toLowerCase())}%` : null;
  const limit = input.limit === Number.MAX_SAFE_INTEGER ? null : input.limit;
  const result = await pool.query<ProjectAccessRow>(
    `SELECT p.id::text,
            p.team_id::text,
            p.name,
            p.slug,
            p.description,
            p.updated_at,
            to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_updated_at,
            p.visibility,
            p.default_access,
            p.created_by::text,
            pc.role AS collaborator_role,
            ${teamMembershipSql("p.team_id", "$1")} AS has_project_team_membership,
            ${legacyCreatorTaskExistsSql("p.id", "$1")} AS has_task_as_creator,
            ${viewerScopeSql("p.team_id", "$1")} AS viewer_scope
       FROM projects p
       LEFT JOIN project_collaborators pc
         ON pc.project_id = p.id AND pc.user_id = $1 AND ${effectiveCollaboratorSql("pc", "$1")}
      WHERE p.status = 'active'
        AND p.kind <> 'inbox'
        AND ${projectTeamMemberSql("p.team_id", "$1", "$2::uuid")}
        AND (
          p.created_by = $1
          OR ($2::uuid IS NOT NULL AND p.team_id = $2)
          OR pc.user_id IS NOT NULL
          OR ${legacyCreatorTaskExistsSql("p.id", "$1")}
        )
        AND ($3::text IS NULL OR lower(p.name) LIKE $3 ESCAPE '\\' OR lower(p.slug) LIKE $3 ESCAPE '\\')
        AND ($4::timestamptz IS NULL OR (p.updated_at, p.id) < ($4::timestamptz, $5::uuid))
      ORDER BY p.updated_at DESC, p.id DESC
      LIMIT COALESCE($6::int, 2147483647)`,
    [actor.userId, actor.teamId, query, input.position?.updated_at ?? null, input.position?.id ?? null, limit],
  );
  return result.rows;
}

function projectRowAllowsView(row: ProjectAccessRow, actor: ExternalActor): boolean {
  const isTeamMember = actor.teamId !== null && row.team_id === actor.teamId;
  const role = deriveProjectAccessRole(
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
    actor,
  );
  return accessRoleAllows(role, "view");
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}
