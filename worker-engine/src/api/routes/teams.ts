import { legacyTaskKindSql } from "@/projects/chat-access.ts";
/**
 * Team route handlers.
 *
 * GET /teams/:teamId/members[?project_id=<uuid>] — list team members (auth required)
 */

import { memberAllowlistColumnSql } from "@/agent/model-capabilities/team-model-allowlist.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { canManageTeamSettings, toSpendLimitWire } from "@/api/routes/team-settings.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { BillingService } from "@/billing/billing-service.ts";
import type { PgPool } from "@/db/pool.ts";
import { loadMemberProjectAccessRoles, projectAccessLevel, resolveProjectAccess } from "@/projects/collaboration.ts";
import { canSeeTeammatesWork } from "@/projects/viewer-scope.ts";
import { ForbiddenError, isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";

/** Query key that asks the roster for each member's access to one project (the Assign-to picker). */
export const TEAM_MEMBERS_PROJECT_PARAM = "project_id";

/** `?project_id=` parsed once at the route boundary; null when absent. */
export function parseMembersProjectParam(req: Request): string | null {
  const raw = new URL(req.url).searchParams.get(TEAM_MEMBERS_PROJECT_PARAM);
  if (raw === null || raw === "") return null;
  if (!isValidUUID(raw)) {
    throw new ValidationError("project_id must be a valid UUID", { project_id: "must be a valid UUID" });
  }
  return raw;
}

export function createTeamHandlers(pool: PgPool, billingService?: Pick<BillingService, "getTeamMemberSpendLimits">) {
  /**
   * GET /teams/:teamId/members
   *
   * Whoever manages Team settings also gets each member's spending limit and
   * model list and group, so they can see who is capped and how much is left.
   * Everyone else gets the roster — except a member whose team group sees only
   * their own work, who gets only their own row, so nobody learns who else is in it.
   *
   * Every row also carries what the Assign-to picker shows and sorts by: the
   * member's title and group name, and when the viewer last assigned them a task.
   * With `?project_id=` (a project the viewer can open; any other answers 404),
   * each row says whether that member can edit, view or not open the project,
   * and `viewer_can_add_to_project` whether the viewer may share it with them.
   */
  async function handleListMembers(req: Request, ctx: AuthContext, teamId: string): Promise<Response> {
    if (ctx.teamId !== teamId) {
      throw new ForbiddenError("You are not a member of this team");
    }
    const projectId = parseMembersProjectParam(req);
    const viewerProjectRole = projectId ? (await resolveProjectAccess(pool, projectId, ctx))?.role : null;
    // A project the viewer cannot open and a missing one answer the same 404.
    if (projectId && (!viewerProjectRole || viewerProjectRole === "none")) {
      throw new NotFoundError("project", "not_found");
    }

    const result = await pool.query<{
      id: string;
      name: string;
      email: string;
      role: string;
      user_role: string;
      avatar_url: string | null;
      created_at: Date;
      allowed_agent_models: string[] | null;
      group_id: string | null;
      group_name: string | null;
      job_title: string | null;
      last_assigned_by_me_at: Date | string | null;
    }>(
      `SELECT u.id, u.name, u.email, tm.role, u.role AS user_role, u.avatar_url, tm.created_at,
              ${memberAllowlistColumnSql("tm")} AS allowed_agent_models,
              tm.group_id::text AS group_id,
              tg.name AS group_name,
              u.job_title,
              (SELECT MAX(assigned.created_at)
                 FROM (SELECT * FROM tasks assigned WHERE ${legacyTaskKindSql("assigned")}) assigned
                WHERE assigned.created_by = $2 AND assigned.assigned_to = u.id) AS last_assigned_by_me_at
       FROM memberships tm
       JOIN users u ON tm.user_id = u.id
       LEFT JOIN team_groups tg ON tg.id = tm.group_id AND tg.team_id = tm.team_id
       WHERE tm.team_id = $1
         AND ($3::boolean OR tm.user_id = $2)
       ORDER BY tm.created_at ASC`,
      [teamId, ctx.userId, await canSeeTeammatesWork(pool, teamId, ctx)],
    );

    const projectRoles = projectId
      ? await loadMemberProjectAccessRoles(
          pool,
          projectId,
          teamId,
          result.rows.map((row) => ({ userId: row.id, userRole: row.user_role, teamRole: row.role })),
        )
      : null;

    // Spending limits and each member's model list are the manager's policy about
    // that person; only the people who can change them see them, not every teammate.
    const canManage = canManageTeamSettings(ctx);
    const spendLimits = billingService && canManage ? await billingService.getTeamMemberSpendLimits(teamId) : null;

    return jsonResponse({
      members: result.rows.map((row) => ({
        id: row.id,
        name: row.name,
        email: row.email,
        role: row.role,
        avatarUrl: row.avatar_url,
        joinedAt: row.created_at,
        job_title: row.job_title ?? null,
        group_name: row.group_name ?? null,
        last_assigned_by_me_at: row.last_assigned_by_me_at ? new Date(row.last_assigned_by_me_at).toISOString() : null,
        ...(projectRoles ? { project_access: projectAccessLevel(projectRoles.get(row.id) ?? "none") } : {}),
        ...(spendLimits ? { spend_limit: toSpendLimitWire(spendLimits.get(row.id) ?? null) } : {}),
        ...(canManage ? { allowed_agent_models: row.allowed_agent_models ?? null, group_id: row.group_id } : {}),
      })),
      // Only the project's owner may share it, so only they can add a teammate while assigning.
      ...(projectId ? { viewer_can_add_to_project: viewerProjectRole === "owner" } : {}),
    });
  }

  return {
    handleListMembers,
  };
}
