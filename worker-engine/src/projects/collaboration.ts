import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  canSeeTeammatesWork,
  loadViewerScope,
  parseViewerScope,
  type ViewerScope,
  viewerScopeSql,
} from "@/projects/viewer-scope.ts";
import { ForbiddenError } from "@/shared/errors.ts";

export type ProjectVisibility = "private" | "team";
export type ProjectDefaultAccess = "view" | "edit";
export type ProjectCollaboratorRole = "editor" | "viewer";
export type ProjectAccessRole = "owner" | "editor" | "viewer" | "none";
export type ProjectCapability = "view" | "edit";
export type ProjectActivityEntityKind = "project" | "folder" | "file" | "share";
export type ProjectActivityAction =
  | "created"
  | "renamed"
  | "moved"
  | "uploaded"
  | "updated"
  | "deleted"
  | "shared"
  | "permission_changed";

export interface ProjectPermissionSeed {
  createdBy: string | null;
  visibility: ProjectVisibility;
  defaultAccess: ProjectDefaultAccess;
  collaboratorRole: ProjectCollaboratorRole | null;
  /**
   * Whether the user is currently a member of the project's team. Gates all
   * team-bound roles (teamRole admin/owner, team visibility default access)
   * so a user who is "owner" of THEIR OWN personal team cannot accidentally
   * unlock a project in a foreign team they happen to reach via the
   * orphan-task escape hatch below.
   */
  isTeamMember: boolean;
  /**
   * Whether the user holds a membership in the project's team, current team
   * or not (a personal workspace they still own, a team they belong to but
   * have not selected). Every project role needs this or `isTeamMember`: a
   * person removed from a team keeps no role in its projects, including the
   * ones they created and the ones shared with them.
   */
  hasProjectTeamMembership: boolean;
  /**
   * Read-only escape hatch for the 2026-05-06 personal-team-fallback
   * fallout: pre-v2 tasks that stayed pinned to a former team's project.
   * Only legacy tasks count ({@link legacyCreatorTaskExistsSql}), so a removed
   * collaborator's own chats never keep the project open to them.
   */
  hasTaskAsCreator: boolean;
  /**
   * The user's viewer scope in the project's team (their team group's rule,
   * `viewerScopeSql`). Decides what team visibility grants a plain member:
   * `own` gets nothing from it, `all` also sees private projects.
   */
  viewerScope: ViewerScope;
  /**
   * The user is the primary talent of a Human task in this project
   * ({@link marketplaceAssignmentGrantSql}). The one exception to "outsiders get
   * nothing": it opens the project as an editor while the assignment lives.
   */
  marketplaceAssignment?: boolean;
}

export interface ProjectCollaboratorSummary {
  project_id: string;
  user_id: string;
  name: string | null;
  email: string;
  avatar_url: string | null;
  role: "owner" | ProjectCollaboratorRole;
  access_reason: "owner" | "direct";
}

export interface ProjectActivityRow {
  id: string;
  project_id: string;
  actor_user_id: string | null;
  actor_name: string | null;
  actor_email: string | null;
  entity_kind: ProjectActivityEntityKind;
  entity_id: string | null;
  action: ProjectActivityAction;
  summary: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export function validateProjectDefaultAccess(raw: unknown): ProjectDefaultAccess {
  if (raw !== "view" && raw !== "edit") {
    throw new Error("default_access must be 'view' or 'edit'");
  }
  return raw;
}

export function validateProjectCollaboratorRole(raw: unknown): ProjectCollaboratorRole {
  if (raw !== "editor" && raw !== "viewer") {
    throw new Error("role must be 'editor' or 'viewer'");
  }
  return raw;
}

export function accessRoleAllows(role: ProjectAccessRole, capability: ProjectCapability): boolean {
  if (role === "owner" || role === "editor") return true;
  if (role === "viewer") return capability === "view";
  return false;
}

/** The strongest capability a role grants, as the wire names it: `edit`, `view` or `none`. */
export function projectAccessLevel(role: ProjectAccessRole): ProjectCapability | "none" {
  if (accessRoleAllows(role, "edit")) return "edit";
  if (accessRoleAllows(role, "view")) return "view";
  return "none";
}

export function deriveProjectAccessRole(
  seed: ProjectPermissionSeed,
  ctx: Pick<AuthContext, "userId" | "userRole" | "teamRole">,
): ProjectAccessRole {
  // Global Awesomic Studio admin trumps team membership.
  if (ctx.userRole === "admin") return "owner";
  // Every role below belongs to the project's team: removing someone from the
  // team ends their ownership of the projects they created and their shares.
  // The one exception: a Human task's primary talent works in the client's project
  // while the assignment lives (marketplace/talent-access-service.ts).
  if (!seed.isTeamMember && !seed.hasProjectTeamMembership) return seed.marketplaceAssignment ? "editor" : "none";
  if (seed.createdBy && ctx.userId && seed.createdBy === ctx.userId) return "owner";

  // Team-bound roles only apply when the user actually belongs to the
  // project's team. `ctx.teamRole` describes the user's role in their
  // CURRENT team — a personal-team owner is NOT the project's team's owner.
  if (seed.isTeamMember) {
    if (ctx.teamRole === "owner" || ctx.teamRole === "admin") return "owner";
    if (seed.collaboratorRole) return seed.collaboratorRole === "editor" ? "editor" : "viewer";
    // A member whose group sees only their own work gets nothing from team
    // visibility; one whose group sees everything also sees private projects.
    if (seed.viewerScope === "own") return "none";
    if (seed.visibility === "team") return seed.defaultAccess === "edit" ? "editor" : "viewer";
    if (seed.viewerScope === "all") return "viewer";
    return "none";
  }

  // A member of the project's team working from another current team keeps
  // their explicit share.
  if (seed.collaboratorRole) return seed.collaboratorRole === "editor" ? "editor" : "viewer";

  // Read-only orphan escape: a member whose current team is elsewhere keeps
  // read access to a project holding a legacy task they created.
  if (seed.hasTaskAsCreator) return "viewer";

  return "none";
}

/**
 * SQL predicate for the orphan escape hatch: the user created a pre-v2 task
 * (one with legacy `runs`) in the project. v2 chats never qualify, so a
 * removed cross-team collaborator loses the project with their grant.
 */
export function legacyCreatorTaskExistsSql(projectIdSql: string, userIdSql: string): string {
  return `EXISTS (
    SELECT 1
      FROM tasks creator_task
     WHERE creator_task.project_id = ${projectIdSql}
       AND creator_task.created_by = ${userIdSql}
       AND EXISTS (SELECT 1 FROM runs legacy_run WHERE legacy_run.task_id = creator_task.id)
  )`;
}

/** SQL predicate: the user holds a membership in the given team. */
export function teamMembershipSql(teamIdSql: string, userIdSql: string): string {
  return `EXISTS (
    SELECT 1
      FROM memberships team_member
     WHERE team_member.team_id = ${teamIdSql}
       AND team_member.user_id = ${userIdSql}
  )`;
}

/**
 * SQL twin of the first gate in {@link deriveProjectAccessRole}: the project's
 * team is the actor's current team, or the actor holds a membership in it.
 * List queries that filter projects in SQL AND this onto every role branch.
 */
export function projectTeamMemberSql(projectTeamIdSql: string, userIdSql: string, actorTeamIdSql: string): string {
  return `(${projectTeamIdSql} = ${actorTeamIdSql} OR ${teamMembershipSql(projectTeamIdSql, userIdSql)})`;
}

/**
 * The one definition of the Marketplace grant: the user holds a
 * `marketplace_assignment` collaborator row in the project AND is the primary
 * talent of a Human task in it. It needs a live assignment, so a row a revoke
 * missed can never leave access behind.
 */
export function marketplaceAssignmentGrantSql(projectIdSql: string, userIdSql: string): string {
  // Read from the talent's own Human tasks, each placed by its primary key: joining
  // `tasks` on the project instead hashes every chat of a big project on each check.
  return `EXISTS (
    SELECT 1
      FROM project_collaborators mpc
     WHERE mpc.project_id = ${projectIdSql}
       AND mpc.user_id = ${userIdSql}
       AND mpc.source = 'marketplace_assignment'
       AND EXISTS (
         SELECT 1
           FROM marketplace_tasks mmt
          WHERE mmt.primary_talent_user_id = mpc.user_id
            AND (SELECT mht.project_id FROM tasks mht WHERE mht.id = mmt.task_id) = mpc.project_id
       )
  )`;
}

/**
 * The collaborator row `alias` gives its holder a role: a manual share always, a Marketplace row only
 * while it grants — the row's project is the project of a Human task its holder is the primary talent
 * of, the same rule as {@link marketplaceAssignmentGrantSql} applied to this row. After its assignment
 * ends, a Marketplace row only awaits its cleanup, and must never lift anyone's role, a member's
 * included. Every reader that turns `project_collaborators` into a role or a listing ANDs this onto
 * the row.
 *
 * A reader that already holds the row's person as a parameter passes it as `userIdSql`: the set of
 * that person's Human task projects is then read once per statement. Left to the default (the row's
 * own column, for lists of many people) it is read per row. Each Human task's project is looked up
 * by primary key, never by joining the project's tasks, which hashes every chat of a big project.
 */
export function effectiveCollaboratorSql(alias: string, userIdSql = `${alias}.user_id`): string {
  return `(${alias}.source = 'manual' OR ${alias}.project_id IN (
    SELECT talent_task.project_id
      FROM (
        SELECT (SELECT human_task.project_id FROM tasks human_task WHERE human_task.id = talent_link.task_id) AS project_id
          FROM marketplace_tasks talent_link
         WHERE talent_link.primary_talent_user_id = ${userIdSql}
      ) talent_task
     WHERE talent_task.project_id IS NOT NULL
  ))`;
}

/**
 * Which chats of a project a talent who reaches it only through the Marketplace
 * grant may see: their task's Human task chat and the chats tied to that task
 * (`tasks.marketplace_task_id`, set by migration 382's trigger). True for every
 * other viewer and every chat outside a project. It only narrows, never grants:
 * every chat list ANDs it, and `authorizeTaskAccess` applies it per chat.
 * Admin callers skip it.
 */
export function marketplaceTalentChatScopeSql(taskSql: string, userIdSql: string): string {
  // Each set reads only the viewer's own rows and none refers to the chat, so it is an
  // ARRAY(...) the statement computes once (an InitPlan) and every chat compares against.
  // A per-chat subquery here cost a lookup per chat; an IN (subquery) became a hashed
  // SubPlan that the planner charges again on every outer row of a nested loop (an
  // ordinary member's Files list and followed chats). Every array holds NOT NULL values:
  // `<> ALL` of an empty array is true and `= ANY` of one is false, as NOT IN / IN were.
  return `(
    ${taskSql}.project_id IS NULL
    OR ${taskSql}.project_id <> ALL (ARRAY(
      SELECT scope_grant.project_id
        FROM project_collaborators scope_grant
       WHERE scope_grant.user_id = ${userIdSql}
         AND scope_grant.source = 'marketplace_assignment'
         AND NOT EXISTS (
           SELECT 1
             FROM projects scope_project
             JOIN memberships scope_member ON scope_member.team_id = scope_project.team_id
            WHERE scope_project.id = scope_grant.project_id
              AND scope_member.user_id = ${userIdSql}
         )
    ))
    OR ${taskSql}.id = ANY (ARRAY(
      SELECT smt.task_id FROM marketplace_tasks smt WHERE smt.primary_talent_user_id = ${userIdSql}
    ))
    OR (
      ${taskSql}.marketplace_task_id IS NOT NULL
      AND ROW(${taskSql}.project_id, ${taskSql}.marketplace_task_id) = ANY (ARRAY(
        SELECT ROW(sht.project_id, smt.marketplace_task_id)
          FROM marketplace_tasks smt
          JOIN tasks sht ON sht.id = smt.task_id
         WHERE smt.primary_talent_user_id = ${userIdSql}
           AND sht.project_id IS NOT NULL
      ))
    )
  )`;
}

/** The task-list viewer predicate in its two forms (see {@link chatViewerPredicateSql}). */
export interface ChatViewerPredicate {
  /** Each chat checks its own project: for a read by an index that stops at the page. */
  perChat: string;
  /**
   * The chats' projects are checked as one set, `projectIdsSql` (an SQL query of project ids that
   * holds every chat's project), once per statement: for a set of chats read whole before the page.
   */
  forProjects(projectIdsSql: string): string;
}

/**
 * Which chats the viewer may see in a task list, in SQL: the twin of {@link authorizeTaskAccess}
 * over `taskSql` (a `tasks` alias). The creator keeps their own inbox chat while they belong to its
 * team, a team chat outside any project follows the viewer's group rule, and a chat in a project
 * follows the viewer's current project role like anyone else's. Every argument is trusted SQL
 * (`$n` placeholders), never user input. Both forms answer the same; they differ in how often the
 * project rule runs, so the caller picks per read.
 */
export function chatViewerPredicateSql(
  taskSql: string,
  userIdSql: string,
  teamIdSql: string,
  teamRoleSql: string,
): ChatViewerPredicate {
  // The viewer's group rule in their current team; uncorrelated, so read once per query.
  const viewerScope = viewerScopeSql(teamIdSql, userIdSql);
  // The projects (matched by `projectMatchSql`) whose chats the viewer may see by project role.
  const visibleProjectsSql = (projectMatchSql: string) => `
            SELECT p.id
              FROM projects p
              LEFT JOIN project_collaborators pc
                ON pc.project_id = p.id
               AND pc.user_id = ${userIdSql}
               AND ${effectiveCollaboratorSql("pc", userIdSql)}
             WHERE ${projectMatchSql}
               AND p.status = 'active'
               AND (
                 ${projectTeamMemberSql("p.team_id", userIdSql, teamIdSql)}
                 OR ${marketplaceAssignmentGrantSql("p.id", userIdSql)}
               )
               AND (
                 p.created_by = ${userIdSql}
                 OR pc.role IS NOT NULL
                 OR (
                   ${teamIdSql} IS NOT NULL
                   AND p.team_id = ${teamIdSql}
                   AND (
                     ${teamRoleSql} IN ('owner', 'admin')
                     OR (p.visibility = 'team' AND ${viewerScope} <> 'own')
                     OR ${viewerScope} = 'all'
                   )
                 )
                 OR (
                   -- The legacy-creator escape is for users outside the project's team only;
                   -- a same-team member without a grant gets nothing (deriveProjectAccessRole).
                   (p.team_id <> ${teamIdSql} OR ${teamIdSql} IS NULL)
                   AND ${legacyCreatorTaskExistsSql("p.id", userIdSql)}
                 )
               )`;
  const predicate = (projectVisibleSql: string) => `(
        (
          ${taskSql}.created_by = ${userIdSql}
          AND ${taskSql}.project_id IS NULL
          AND (${taskSql}.team_id IS NULL OR ${teamMembershipSql(`${taskSql}.team_id`, userIdSql)})
        )
        OR (
          ${taskSql}.project_id IS NULL
          AND ${teamIdSql} IS NOT NULL
          AND ${taskSql}.team_id = ${teamIdSql}
          AND (${teamRoleSql} IN ('owner', 'admin') OR ${viewerScope} <> 'own')
        )
        OR (
          ${taskSql}.project_id IS NOT NULL
          AND ${projectVisibleSql}
        )
      )`;
  return {
    perChat: predicate(`EXISTS (${visibleProjectsSql(`p.id = ${taskSql}.project_id`)})`),
    forProjects: (projectIdsSql) =>
      predicate(`${taskSql}.project_id = ANY (ARRAY(${visibleProjectsSql(`p.id IN (${projectIdsSql})`)}))`),
  };
}

/**
 * Someone other than its talent writes in a chat a Marketplace talent started in a client
 * project. That chat is filed under the talent's team (migration 382), so the team-scoped
 * resources a chat reaches through `tasks.team_id` (apps, credentials, always-on skills) are
 * withheld from such a turn: the client never reaches the talent's team through it.
 */
export function marketplaceTalentChatOtherAuthorSql(taskIdSql: string, authorSql: string): string {
  return `EXISTS (
    SELECT 1
      FROM tasks talent_chat
     WHERE talent_chat.id = ${taskIdSql}
       AND ${marketplaceTalentChatSql("talent_chat")}
       AND talent_chat.created_by::text IS DISTINCT FROM (${authorSql})::text
  )`;
}

/**
 * The chat is one a Marketplace talent started in a client project: tied to the task
 * (migration 382's trigger) and filed under the talent's team, not the project's.
 */
export function marketplaceTalentChatSql(taskSql: string): string {
  return `(${taskSql}.marketplace_task_id IS NOT NULL
    AND ${taskSql}.team_id IS DISTINCT FROM (
      SELECT talent_project.team_id FROM projects talent_project WHERE talent_project.id = ${taskSql}.project_id
    ))`;
}

/**
 * The chat was started by a Marketplace talent who is not a member of the project's team, whichever
 * team it is filed under: a talent with no team of their own keeps the chat on the client's team
 * (migration 382's trigger), and it is still theirs.
 */
export function marketplaceTalentAuthoredChatSql(taskSql: string): string {
  return `(${taskSql}.marketplace_task_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
        FROM projects author_project
        JOIN memberships author_member ON author_member.team_id = author_project.team_id
       WHERE author_project.id = ${taskSql}.project_id
         AND author_member.user_id = ${taskSql}.created_by
    ))`;
}

/** Why a talent on the Marketplace grant cannot delete: they see, edit and publish the client's files, never delete them. */
export const MARKETPLACE_TALENT_DELETE_REFUSAL = "A Marketplace talent can't delete the client's files";

/** Refuses a file or folder delete by a viewer who reaches the project only through the Marketplace grant. */
export function refuseMarketplaceTalentDelete(access: Pick<ResolvedProjectAccess, "marketplaceTalentOnly">): void {
  if (access.marketplaceTalentOnly) throw new ForbiddenError(MARKETPLACE_TALENT_DELETE_REFUSAL);
}

export interface ResolvedProjectAccess {
  role: ProjectAccessRole;
  /** The project's owning team — the team that pays for and sees work in it. */
  teamId: string;
  visibility: ProjectVisibility;
  defaultAccess: ProjectDefaultAccess;
  /** The role came only from the Marketplace grant: the viewer sees only their task's chats. */
  marketplaceTalentOnly: boolean;
}

/** The role came from the Marketplace grant branch of {@link deriveProjectAccessRole} alone. */
function isMarketplaceTalentOnly(
  ctx: Pick<AuthContext, "userRole">,
  seed: Pick<ProjectPermissionSeed, "isTeamMember" | "hasProjectTeamMembership" | "marketplaceAssignment">,
): boolean {
  return (
    ctx.userRole !== "admin" &&
    !seed.isTeamMember &&
    !seed.hasProjectTeamMembership &&
    seed.marketplaceAssignment === true
  );
}

/**
 * Loads an active project and the actor's effective role on it, without the
 * HTTP middleware layer. Null when the project is missing or not active. The
 * lookup is unscoped on team: `deriveProjectAccessRole` applies team,
 * collaborator and orphan rules, so a cross-team collaborator resolves here.
 */
export async function resolveProjectAccess(
  pool: Pick<PgPool, "query">,
  projectId: string,
  ctx: Pick<AuthContext, "userId" | "userRole" | "teamId" | "teamRole">,
): Promise<ResolvedProjectAccess | null> {
  const projRes = await pool.query<{
    team_id: string;
    visibility: ProjectVisibility;
    default_access: ProjectDefaultAccess;
    created_by: string | null;
  }>(
    `SELECT id, team_id, status, visibility, default_access, created_by
       FROM projects
      WHERE id = $1 AND status = 'active'`,
    [projectId],
  );
  const project = projRes.rows[0];
  if (!project) return null;
  const collab = await pool.query<{ role: "editor" | "viewer" }>(
    `SELECT role FROM project_collaborators pc
      WHERE pc.project_id = $1 AND pc.user_id = $2 AND ${effectiveCollaboratorSql("pc", "$2")}`,
    [projectId, ctx.userId],
  );
  const isTeamMember = ctx.teamId !== null && project.team_id === ctx.teamId;
  const outsideCurrentTeam = isTeamMember
    ? null
    : (
        await pool.query<{ has_project_team_membership: boolean; has_task_as_creator: boolean }>(
          `SELECT ${teamMembershipSql("$1", "$2")} AS has_project_team_membership,
                  ${legacyCreatorTaskExistsSql("$3", "$2")} AS has_task_as_creator`,
          [project.team_id, ctx.userId, projectId],
        )
      ).rows[0];
  const collaboratorRole = collab.rows[0]?.role ?? null;
  // The group rule only narrows a plain member's team-visibility grant; read it
  // only when that is what decides (it is the same 'team' everywhere else).
  const scopeDecides =
    isTeamMember &&
    ctx.userRole !== "admin" &&
    ctx.teamRole !== "owner" &&
    ctx.teamRole !== "admin" &&
    collaboratorRole === null &&
    project.created_by !== ctx.userId;
  const hasProjectTeamMembership = outsideCurrentTeam?.has_project_team_membership === true;
  // Only someone outside the project's team can hold the Marketplace grant; read it only then.
  const marketplaceAssignment =
    outsideCurrentTeam !== null &&
    outsideCurrentTeam !== undefined &&
    !hasProjectTeamMembership &&
    ctx.userRole !== "admin"
      ? (
          await pool.query<{ marketplace_assignment: boolean }>(
            `SELECT ${marketplaceAssignmentGrantSql("$1", "$2")} AS marketplace_assignment`,
            [projectId, ctx.userId],
          )
        ).rows[0]?.marketplace_assignment === true
      : false;
  const role = deriveProjectAccessRole(
    {
      createdBy: project.created_by,
      visibility: project.visibility,
      defaultAccess: project.default_access,
      collaboratorRole,
      isTeamMember,
      hasProjectTeamMembership,
      hasTaskAsCreator: outsideCurrentTeam?.has_task_as_creator === true,
      viewerScope: scopeDecides ? await loadViewerScope(pool, project.team_id, ctx.userId) : "team",
      marketplaceAssignment,
    },
    ctx,
  );
  return {
    role,
    teamId: project.team_id,
    visibility: project.visibility,
    defaultAccess: project.default_access,
    marketplaceTalentOnly: isMarketplaceTalentOnly(ctx, {
      isTeamMember,
      hasProjectTeamMembership,
      marketplaceAssignment,
    }),
  };
}

/**
 * The actor's role on each project, in ONE query whatever the number of
 * projects. The SQL only loads each active project's permission inputs; the
 * canonical `deriveProjectAccessRole` decides, exactly as `resolveProjectAccess`
 * does for one project. Missing or inactive projects resolve to "none".
 */
export async function loadProjectAccessRoles(
  pool: Pick<PgPool, "query">,
  projectIds: readonly string[],
  actor: Pick<AuthContext, "userId" | "userRole" | "teamId" | "teamRole">,
): Promise<Map<string, ProjectAccessRole>> {
  const roles = new Map<string, ProjectAccessRole>(projectIds.map((id) => [id, "none"]));
  if (projectIds.length === 0) return roles;
  const { rows } = await pool.query<{
    id: string;
    team_id: string;
    visibility: ProjectVisibility;
    default_access: ProjectDefaultAccess;
    created_by: string | null;
    collaborator_role: ProjectCollaboratorRole | null;
    has_project_team_membership: boolean;
    has_task_as_creator: boolean;
    viewer_scope: string;
    marketplace_assignment: boolean;
  }>(
    `SELECT p.id::text AS id, p.team_id::text AS team_id, p.visibility, p.default_access,
            p.created_by::text AS created_by, pc.role AS collaborator_role,
            ${teamMembershipSql("p.team_id", "$2::uuid")} AS has_project_team_membership,
            (p.team_id IS DISTINCT FROM $3::uuid AND ${legacyCreatorTaskExistsSql("p.id", "$2::uuid")})
              AS has_task_as_creator,
            ${viewerScopeSql("p.team_id", "$2::uuid")} AS viewer_scope,
            ${marketplaceAssignmentGrantSql("p.id", "$2::uuid")} AS marketplace_assignment
       FROM projects p
       LEFT JOIN project_collaborators pc
         ON pc.project_id = p.id AND pc.user_id = $2::uuid AND ${effectiveCollaboratorSql("pc", "$2::uuid")}
      WHERE p.id = ANY($1::uuid[]) AND p.status = 'active'`,
    [[...new Set(projectIds)], actor.userId, actor.teamId],
  );
  for (const row of rows) {
    roles.set(
      row.id,
      deriveProjectAccessRole(
        {
          createdBy: row.created_by,
          visibility: row.visibility,
          defaultAccess: row.default_access,
          collaboratorRole: row.collaborator_role,
          isTeamMember: actor.teamId !== null && row.team_id === actor.teamId,
          hasProjectTeamMembership: row.has_project_team_membership === true,
          hasTaskAsCreator: row.has_task_as_creator === true,
          viewerScope: parseViewerScope(row.viewer_scope),
          marketplaceAssignment: row.marketplace_assignment === true,
        },
        actor,
      ),
    );
  }
  return roles;
}

/** A team member as `deriveProjectAccessRole` reads them, for {@link loadMemberProjectAccessRoles}. */
export interface ProjectAccessMember {
  userId: string;
  userRole: string;
  teamRole: string | null;
}

/**
 * Each team member's role on one project, in ONE query whatever the size of the
 * team: the same inputs `loadProjectAccessRoles` reads, keyed by member instead
 * of by project, decided by the canonical `deriveProjectAccessRole`. `teamId` is
 * the members' team (their actor team). Missing or inactive project: all "none".
 */
export async function loadMemberProjectAccessRoles(
  pool: Pick<PgPool, "query">,
  projectId: string,
  teamId: string,
  members: readonly ProjectAccessMember[],
): Promise<Map<string, ProjectAccessRole>> {
  const roles = new Map<string, ProjectAccessRole>(members.map((member) => [member.userId, "none"]));
  if (members.length === 0) return roles;
  const { rows } = await pool.query<{
    user_id: string;
    team_id: string;
    visibility: ProjectVisibility;
    default_access: ProjectDefaultAccess;
    created_by: string | null;
    collaborator_role: ProjectCollaboratorRole | null;
    has_project_team_membership: boolean;
    has_task_as_creator: boolean;
    viewer_scope: string;
    marketplace_assignment: boolean;
  }>(
    `SELECT member.user_id::text AS user_id, p.team_id::text AS team_id, p.visibility, p.default_access,
            p.created_by::text AS created_by, pc.role AS collaborator_role,
            ${teamMembershipSql("p.team_id", "member.user_id")} AS has_project_team_membership,
            (p.team_id IS DISTINCT FROM $3::uuid AND ${legacyCreatorTaskExistsSql("p.id", "member.user_id")})
              AS has_task_as_creator,
            ${viewerScopeSql("p.team_id", "member.user_id")} AS viewer_scope,
            ${marketplaceAssignmentGrantSql("p.id", "member.user_id")} AS marketplace_assignment
       FROM projects p
      CROSS JOIN unnest($2::uuid[]) AS member(user_id)
       LEFT JOIN project_collaborators pc
         ON pc.project_id = p.id AND pc.user_id = member.user_id AND ${effectiveCollaboratorSql("pc")}
      WHERE p.id = $1::uuid AND p.status = 'active'`,
    [projectId, [...new Set(members.map((member) => member.userId))], teamId],
  );
  const byId = new Map(members.map((member) => [member.userId, member]));
  for (const row of rows) {
    const member = byId.get(row.user_id);
    if (!member) continue;
    roles.set(
      row.user_id,
      deriveProjectAccessRole(
        {
          createdBy: row.created_by,
          visibility: row.visibility,
          defaultAccess: row.default_access,
          collaboratorRole: row.collaborator_role,
          isTeamMember: row.team_id === teamId,
          hasProjectTeamMembership: row.has_project_team_membership === true,
          hasTaskAsCreator: row.has_task_as_creator === true,
          viewerScope: parseViewerScope(row.viewer_scope),
          marketplaceAssignment: row.marketplace_assignment === true,
        },
        { userId: member.userId, userRole: member.userRole, teamRole: member.teamRole },
      ),
    );
  }
  return roles;
}

/**
 * Role-only form of {@link resolveProjectAccess}: `"none"` when the project is
 * missing, archived, or the actor has no access. Used by non-HTTP call sites
 * that bind a project to a task/run, where `withProjectAccess` can't run.
 */
export async function authorizeProjectForActor(
  pool: Pick<PgPool, "query">,
  projectId: string,
  ctx: Pick<AuthContext, "userId" | "userRole" | "teamId" | "teamRole">,
): Promise<ProjectAccessRole> {
  return (await resolveProjectAccess(pool, projectId, ctx))?.role ?? "none";
}

export interface TaskAccessSeed {
  /** The chat's id; null asks about "a chat of this project in general" (a talent on the grant alone gets false). */
  id: string | null;
  createdBy: string | null;
  teamId: string | null;
  projectId: string | null;
}

/**
 * Unified VIEW/EDIT authorization for a task's chat transcript + preview, on
 * the single project access model (System A). A task inherits its project's
 * access rules; a task with no explicit project belongs to the team inbox
 * (visibility=team, default_access=edit — migrations 057/093) so any member of
 * the task's team may view it.
 *
 * Replaces the legacy "owner-or-any-teammate-or-admin" gate (System B) that
 * ignored `project_collaborators` + project visibility — the root cause of the
 * two §37 bugs: a private project's transcript leaking to every teammate, and a
 * collaborator being denied the project's own preview.
 */
export async function authorizeTaskAccess(
  pool: Pick<PgPool, "query">,
  task: TaskAccessSeed,
  ctx: Pick<AuthContext, "userId" | "userRole" | "teamId" | "teamRole">,
  capability: ProjectCapability = "view",
): Promise<boolean> {
  if (ctx.userRole === "admin") return true;
  // A chat in a project follows the creator's current project role like anyone
  // else's: its workspace is the whole project tree, so removing a collaborator
  // or making the project private must close their own chats too.
  if (task.projectId) {
    const access = await resolveProjectAccess(pool, task.projectId, ctx);
    if (!access || access.role === "none" || !accessRoleAllows(access.role, capability)) return false;
    if (!access.marketplaceTalentOnly) return true;
    // A talent on the Marketplace grant alone sees only their task's chats.
    if (task.id === null) return false;
    const scoped = await pool.query<{ visible: boolean; source: string }>(
      `SELECT ${marketplaceTalentChatScopeSql("t", "$2::uuid")} AS visible, t.source FROM tasks t WHERE t.id = $1`,
      [task.id, ctx.userId],
    );
    const chat = scoped.rows[0];
    // The client's Human task is read-only to its talent: no rename, archive, status change or delete.
    return chat?.visible === true && (capability === "view" || chat.source !== "human");
  }
  // No explicit project → team inbox (team-visible, edit by default): any
  // member of the task's team may view AND edit, matching the inbox project —
  // except a member whose group sees only their own work, who keeps only the
  // chats they started (below).
  if (
    ctx.teamId != null &&
    task.teamId != null &&
    task.teamId === ctx.teamId &&
    (task.createdBy === ctx.userId || (await canSeeTeammatesWork(pool, task.teamId, ctx)))
  ) {
    return true;
  }
  // The creator keeps their own chat from another current team only while
  // they still belong to the chat's team; a teamless chat is the creator's alone.
  if (task.createdBy == null || ctx.userId == null || task.createdBy !== ctx.userId) return false;
  if (task.teamId == null) return true;
  const membership = await pool.query<{ member: boolean }>(`SELECT ${teamMembershipSql("$1", "$2")} AS member`, [
    task.teamId,
    ctx.userId,
  ]);
  return membership.rows[0]?.member === true;
}

export async function loadProjectCollaboratorSummaries(
  pool: PgPool,
  projectIds: string[],
): Promise<Map<string, ProjectCollaboratorSummary[]>> {
  const ids = Array.from(new Set(projectIds));
  const grouped = new Map<string, ProjectCollaboratorSummary[]>();
  if (ids.length === 0) return grouped;

  const ownerRows = await pool.query<ProjectCollaboratorSummary>(
    `SELECT p.id AS project_id,
            u.id AS user_id,
            u.name,
            u.email,
            u.avatar_url,
            'owner'::text AS role,
            'owner'::text AS access_reason
       FROM projects p
       JOIN users u ON u.id = p.created_by
      WHERE p.id = ANY($1::uuid[])`,
    [ids],
  );
  const collaboratorRows = await pool.query<ProjectCollaboratorSummary>(
    `SELECT pc.project_id,
            u.id AS user_id,
            u.name,
            u.email,
            u.avatar_url,
            pc.role,
            'direct'::text AS access_reason
       FROM project_collaborators pc
       JOIN users u ON u.id = pc.user_id
      WHERE pc.project_id = ANY($1::uuid[]) AND ${effectiveCollaboratorSql("pc")}`,
    [ids],
  );

  for (const row of [...ownerRows.rows, ...collaboratorRows.rows]) {
    const list = grouped.get(row.project_id);
    if (list) list.push(row);
    else grouped.set(row.project_id, [row]);
  }
  for (const list of grouped.values()) {
    list.sort((a, b) => {
      const rank = (role: ProjectCollaboratorSummary["role"]) => (role === "owner" ? 0 : role === "editor" ? 1 : 2);
      return rank(a.role) - rank(b.role) || (a.name ?? a.email).localeCompare(b.name ?? b.email);
    });
  }
  return grouped;
}

export interface ChatParticipant {
  user_id: string;
  name: string | null;
  email: string;
  avatar_url: string | null;
}

interface ChatParticipantRow extends ChatParticipant {
  task_id: string;
}

/**
 * Per-chat participant summaries for the sidebar avatar stack. A participant is
 * a distinct HUMAN user who has authored a chat message OR a comment on the
 * task, excluding the requesting user. Batched over a task-id set in ONE query
 * (mirrors `loadProjectCollaboratorSummaries`), UNION-ing the two identity
 * sources, then grouped + deduped by user in memory.
 *
 * Sources:
 *   1. `agent_messages` (role=user, message_type=message): the human author id
 *      lives in `content->'author'->>'id'`. Joined to the task via the message's
 *      session (`agent_sessions.task_id`). Joined to users on `id::text` so a
 *      non-UUID author payload can never raise a cast error — it simply misses.
 *   2. `agent_task_comments.author_id` (guests write NULL; soft-deleted rows
 *      excluded via `deleted_at IS NULL`).
 */
export async function loadChatParticipantSummaries(
  pool: PgPool,
  taskIds: string[],
  currentUserId: string,
): Promise<Map<string, ChatParticipant[]>> {
  const ids = Array.from(new Set(taskIds));
  const grouped = new Map<string, ChatParticipant[]>();
  if (ids.length === 0) return grouped;

  const rows = await pool.query<ChatParticipantRow>(
    `SELECT DISTINCT task_id, user_id, name, email, avatar_url
       FROM (
         SELECT s.task_id AS task_id,
                u.id AS user_id,
                u.name,
                u.email,
                u.avatar_url
           FROM agent_messages m
           JOIN agent_sessions s ON s.id = m.session_id
           JOIN users u ON u.id::text = m.content->'author'->>'id'
          WHERE s.task_id = ANY($1::uuid[])
            AND m.role = 'user'
            AND m.message_type = 'message'
            AND u.id::text <> $2
         UNION ALL
         SELECT c.task_id AS task_id,
                u.id AS user_id,
                u.name,
                u.email,
                u.avatar_url
           FROM agent_task_comments c
           JOIN users u ON u.id = c.author_id
          WHERE c.task_id = ANY($1::uuid[])
            AND c.author_id IS NOT NULL
            AND c.deleted_at IS NULL
            AND u.id::text <> $2
       ) participants`,
    [ids, currentUserId],
  );

  const seen = new Map<string, Set<string>>();
  for (const row of rows.rows) {
    let userIds = seen.get(row.task_id);
    if (!userIds) {
      userIds = new Set<string>();
      seen.set(row.task_id, userIds);
    }
    if (userIds.has(row.user_id)) continue;
    userIds.add(row.user_id);
    const participant: ChatParticipant = {
      user_id: row.user_id,
      name: row.name,
      email: row.email,
      avatar_url: row.avatar_url,
    };
    const list = grouped.get(row.task_id);
    if (list) list.push(participant);
    else grouped.set(row.task_id, [participant]);
  }
  for (const list of grouped.values()) {
    list.sort((a, b) => (a.name ?? a.email).localeCompare(b.name ?? b.email));
  }
  return grouped;
}

export async function loadProjectActivity(pool: PgPool, projectId: string, limit = 25): Promise<ProjectActivityRow[]> {
  const res = await pool.query<ProjectActivityRow>(
    `SELECT pae.id,
            pae.project_id,
            pae.actor_user_id,
            u.name AS actor_name,
            u.email AS actor_email,
            pae.entity_kind,
            pae.entity_id,
            pae.action,
            pae.summary,
            CASE
              WHEN pae.metadata IS NULL THEN '{}'::jsonb
              ELSE pae.metadata
            END AS metadata,
            pae.created_at
       FROM project_activity_events pae
       LEFT JOIN users u ON u.id = pae.actor_user_id
      WHERE pae.project_id = $1
      ORDER BY pae.created_at DESC
      LIMIT $2`,
    [projectId, limit],
  );
  return res.rows.map((row) => ({
    ...row,
    metadata:
      row.metadata && typeof row.metadata === "object"
        ? row.metadata
        : typeof row.metadata === "string"
          ? (JSON.parse(row.metadata) as Record<string, unknown>)
          : {},
  }));
}

/** One activity entry; `db` is the pool or the transaction the change it records is written in. */
export async function recordProjectActivity(
  db: Pick<PgPool, "query">,
  input: {
    projectId: string;
    actorUserId: string | null;
    entityKind: ProjectActivityEntityKind;
    entityId?: string | null;
    action: ProjectActivityAction;
    summary: string;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO project_activity_events (project_id, actor_user_id, entity_kind, entity_id, action, summary, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      input.projectId,
      input.actorUserId,
      input.entityKind,
      input.entityId ?? null,
      input.action,
      input.summary,
      JSON.stringify(input.metadata ?? {}),
    ],
  );
}
