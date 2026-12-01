import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { setTaskFollowing } from "@/notifications/task-followers.ts";
import { authorizeTaskAccess } from "@/projects/collaboration.ts";
import { ForbiddenError, isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";

const TASK_FOLLOW_MAX_BYTES = 64;
const TASK_FOLLOW_FIELDS = new Set(["following"]);

export function parseTaskFollowingInput(raw: unknown): { following: boolean } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("request body must be an object");
  }
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).some((key) => !TASK_FOLLOW_FIELDS.has(key)) || typeof record.following !== "boolean") {
    throw new ValidationError("following must be the only field and must be a boolean");
  }
  return { following: record.following };
}

export function createTaskNotificationFollowerRoutes(pool: PgPool) {
  async function update(req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(taskId)) throw new ValidationError("task id must be a UUID");
    const input = parseTaskFollowingInput(await readJsonBody<unknown>(req, { maxBytes: TASK_FOLLOW_MAX_BYTES }));
    const result = await pool.query<{
      created_by: string | null;
      team_id: string | null;
      project_id: string | null;
    }>("SELECT created_by, team_id, project_id FROM tasks WHERE id = $1", [taskId]);
    const task = result.rows[0];
    if (!task) throw new NotFoundError("task", "not_found");
    if (
      !(await authorizeTaskAccess(
        pool,
        { id: taskId, createdBy: task.created_by, teamId: task.team_id, projectId: task.project_id },
        ctx,
      ))
    ) {
      throw new ForbiddenError("You do not have access to this task");
    }
    await setTaskFollowing(pool, { userId: ctx.userId, taskId, following: input.following });
    return jsonResponse({ following: input.following });
  }

  return { update };
}
