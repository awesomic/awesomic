import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { legacyTaskKindSql } from "@/projects/chat-access.ts";
import { authorizeTaskAccess } from "@/projects/collaboration.ts";
import { ForbiddenError, isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import { setChatPinned } from "@/tasks/chat-pins.ts";

export const TASK_PIN_MAX_BYTES = 64;
const TASK_PIN_FIELDS = new Set(["pinned"]);

export function parseTaskPinInput(raw: unknown): { pinned: boolean } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("request body must be an object");
  }
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).some((key) => !TASK_PIN_FIELDS.has(key)) || typeof record.pinned !== "boolean") {
    throw new ValidationError("pinned must be the only field and must be a boolean");
  }
  return { pinned: record.pinned };
}

export function createTaskPinRoutes(pool: PgPool) {
  /** PUT /tasks/:id/pin — star or unstar a chat for the caller only. */
  async function update(req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(taskId)) throw new ValidationError("task id must be a UUID");
    const input = parseTaskPinInput(await readJsonBody<unknown>(req, { maxBytes: TASK_PIN_MAX_BYTES }));
    const result = await pool.query<{
      created_by: string | null;
      team_id: string | null;
      project_id: string | null;
    }>(`SELECT created_by, team_id, project_id FROM tasks WHERE id = $1 AND ${legacyTaskKindSql("tasks")}`, [taskId]);
    const task = result.rows[0];
    if (!task) throw new NotFoundError("task", "not_found");
    // A star changes only the caller's own list, so seeing the chat is enough.
    if (
      !(await authorizeTaskAccess(
        pool,
        { id: taskId, createdBy: task.created_by, teamId: task.team_id, projectId: task.project_id },
        ctx,
        "view",
      ))
    ) {
      throw new ForbiddenError("You do not have access to this task");
    }
    await setChatPinned(pool, { userId: ctx.userId, taskId, pinned: input.pinned });
    return jsonResponse({ pinned: input.pinned });
  }

  return { update };
}
