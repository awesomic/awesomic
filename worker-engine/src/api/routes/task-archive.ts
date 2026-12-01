import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { markTaskArchived, markTaskRestored } from "@/modules/tasks/index.ts";
import { authorizeTaskAccess } from "@/projects/collaboration.ts";
import { ForbiddenError, isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";

/**
 * Archives or restores a person's task on both sides (Studio and the Marketplace) and returns
 * true; false for an agent's chat, which archives here as a plain chat.
 */
export type HumanTaskArchive = (ctx: AuthContext, taskId: string, archived: boolean) => Promise<boolean>;

export function createTaskArchiveRoutes(pool: PgPool, humanArchive?: HumanTaskArchive) {
  async function authorize(taskId: string, ctx: AuthContext): Promise<void> {
    if (!isValidUUID(taskId)) throw new ValidationError("task id must be a UUID");
    const result = await pool.query<{
      created_by: string | null;
      team_id: string | null;
      project_id: string | null;
    }>(`SELECT t.created_by, t.team_id, t.project_id FROM tasks t WHERE t.id = $1`, [taskId]);
    const task = result.rows[0];
    if (!task) throw new NotFoundError("task", "not_found");
    if (
      !(await authorizeTaskAccess(
        pool,
        { id: taskId, createdBy: task.created_by, teamId: task.team_id, projectId: task.project_id },
        ctx,
        // Archiving hides the chat for every collaborator, so it is a mutation:
        // a view-only member must not be able to do it.
        "edit",
      ))
    ) {
      throw new ForbiddenError("You do not have access to this task");
    }
  }

  async function archive(_req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    await authorize(taskId, ctx);
    if (!(await humanArchive?.(ctx, taskId, true))) await markTaskArchived(pool, taskId);
    return new Response(null, { status: 204 });
  }

  async function unarchive(_req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    await authorize(taskId, ctx);
    if (!(await humanArchive?.(ctx, taskId, false))) await markTaskRestored(pool, taskId);
    return new Response(null, { status: 204 });
  }

  return { archive, unarchive };
}
