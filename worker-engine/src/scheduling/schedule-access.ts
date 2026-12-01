/**
 * Who may see, create, change, or fire a scheduled run.
 *
 * A fire runs as the schedule's creator: start-scheduled-turn checks the
 * creator's edit access to the project and posts the stored prompt as them. So
 * binding a schedule to a project, rewriting it, or firing it is acting in that
 * project as its creator — it needs edit access to the project, and changing an
 * existing schedule is reserved to its creator or a team owner/admin. Seeing a
 * schedule (its prompt, task, executions) needs view access to the bound
 * project, exactly like the project's chats; a team-wide schedule (no project)
 * is visible to the whole team, like the team inbox. Its creator can always
 * pause or delete it inside the team, even after losing the project.
 */

import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { accessRoleAllows, loadProjectAccessRoles, type ProjectAccessRole } from "@/projects/collaboration.ts";
import { canSeeTeammatesWork } from "@/projects/viewer-scope.ts";
import type { ScheduledRunRow, SchedulingStore } from "@/scheduling/scheduling-service.ts";
import { ForbiddenError, NotFoundError } from "@/shared/index.ts";

export type ScheduleActor = Pick<AuthContext, "userId" | "userRole" | "teamId" | "teamRole">;
type ScheduleAccess = "none" | "view" | "manage";

/** Team roles that may manage any teammate's schedule. Unknown roles fail closed. */
const TEAM_SCHEDULE_MANAGER_ROLES: readonly string[] = ["owner", "admin"];

function scheduleAccessFor(
  schedule: ScheduledRunRow,
  actor: ScheduleActor,
  projectRole: ProjectAccessRole | null,
  seesTeammatesWork: boolean,
): ScheduleAccess {
  if (!actor.teamId || schedule.team_id !== actor.teamId) return "none";
  if (projectRole !== null && !accessRoleAllows(projectRole, "view")) return "none";
  const isCreator = schedule.created_by !== null && schedule.created_by === actor.userId;
  const isTeamManager =
    actor.userRole === "admin" || (actor.teamRole !== null && TEAM_SCHEDULE_MANAGER_ROLES.includes(actor.teamRole));
  // A teammate's schedule outside any project is the team's, except for a member
  // whose group sees only their own work; inside a project the project role decided above.
  if (!isCreator && !isTeamManager) return projectRole !== null || seesTeammatesWork ? "view" : "none";
  if (projectRole !== null && !accessRoleAllows(projectRole, "edit")) return "view";
  return "manage";
}

/**
 * A new schedule bound to `projectId` will fire as the actor in that project,
 * so creating it needs the same project edit access as managing it. No access
 * → NotFoundError (no existence leak); view only → ForbiddenError.
 */
export async function assertCanScheduleInProject(
  pool: Pick<PgPool, "query">,
  projectId: string,
  actor: ScheduleActor,
): Promise<void> {
  const role = (await loadProjectAccessRoles(pool, [projectId], actor)).get(projectId) ?? "none";
  if (!accessRoleAllows(role, "view")) throw new NotFoundError("project", "not_found");
  if (!accessRoleAllows(role, "edit")) {
    throw new ForbiddenError("Scheduling a run in this project needs edit access to it");
  }
}

/**
 * Loads a schedule the actor may see ("view"), change and fire ("manage"), or
 * turn off ("stop": pause or delete). Hidden → NotFoundError (no existence
 * leak); visible but not theirs to manage → ForbiddenError. Every schedule
 * door — HTTP routes and the in-chat tools — goes through here.
 *
 * "stop" also admits the schedule's creator inside its team whatever their
 * project access: a fire acts in their name, so a creator whose project was
 * archived or whose access was revoked can still turn it off. Turning off only
 * reduces what the schedule does; read, rewrite, resume and fire get no such
 * exception.
 */
export async function loadScheduleForActor(
  store: Pick<SchedulingStore, "get">,
  pool: Pick<PgPool, "query">,
  id: string,
  actor: ScheduleActor,
  need: "view" | "manage" | "stop",
): Promise<ScheduledRunRow> {
  const schedule = await store.get(id);
  if (!schedule || !actor.teamId || schedule.team_id !== actor.teamId) throw new NotFoundError("ScheduledRun", id);
  if (need === "stop" && schedule.created_by !== null && schedule.created_by === actor.userId) return schedule;
  const access = scheduleAccessFor(
    schedule,
    actor,
    schedule.project_id
      ? ((await loadProjectAccessRoles(pool, [schedule.project_id], actor)).get(schedule.project_id) ?? "none")
      : null,
    await canSeeTeammatesWork(pool, schedule.team_id, actor),
  );
  if (access === "none") throw new NotFoundError("ScheduledRun", id);
  if (need !== "view" && access !== "manage") {
    throw new ForbiddenError("Only the schedule's creator or a team admin with edit access can change it");
  }
  return schedule;
}

/** Drops schedules the actor cannot see, resolving every bound project in one query. */
export async function filterViewableSchedules(
  pool: Pick<PgPool, "query">,
  schedules: ScheduledRunRow[],
  actor: ScheduleActor,
): Promise<ScheduledRunRow[]> {
  const roles = await loadProjectAccessRoles(
    pool,
    schedules.flatMap((s) => (s.project_id ? [s.project_id] : [])),
    actor,
  );
  const seesTeammatesWork = actor.teamId ? await canSeeTeammatesWork(pool, actor.teamId, actor) : false;
  return schedules.filter(
    (s) =>
      scheduleAccessFor(s, actor, s.project_id ? (roles.get(s.project_id) ?? "none") : null, seesTeammatesWork) !==
      "none",
  );
}
