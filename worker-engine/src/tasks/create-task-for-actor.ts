import type { AuthContext } from "@/api/middleware/auth.ts";
import { createTaskStore, type TaskRow, type TaskStore } from "@/api/task-db.ts";
import type { PgPool } from "@/db/pool.ts";
import { authorizeProjectForActor } from "@/projects/collaboration.ts";
import { NotFoundError } from "@/shared/index.ts";

export async function createTaskForActor(
  pool: PgPool,
  input: {
    ctx: AuthContext;
    projectId: string | null;
    title: string | null;
    description?: string | null;
    taskId?: string;
  },
  options: { taskStore?: Pick<TaskStore, "create" | "createForRequest"> } = {},
): Promise<{ taskId: string; created: boolean; task: TaskRow }> {
  if (input.projectId) {
    if (!input.ctx.teamId) throw new NotFoundError("project", "not_found");
    if ((await authorizeProjectForActor(pool, input.projectId, input.ctx)) === "none") {
      throw new NotFoundError("project", "not_found");
    }
  }

  const taskStore = options.taskStore ?? createTaskStore(pool);
  const taskInput = {
    title: input.title,
    description: input.description,
    ...(input.ctx.teamId ? { teamId: input.ctx.teamId } : {}),
    createdBy: input.ctx.userId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
  };
  if (!input.taskId) {
    const task = await taskStore.create(taskInput);
    return { taskId: task.id, created: true, task };
  }

  // The same insert-or-return path POST /tasks uses for an Idempotency-Key replay.
  const { task, replayed } = await taskStore.createForRequest({ ...taskInput, id: input.taskId });
  const created = !replayed;
  if (!created && (task.created_by !== input.ctx.userId || task.project_id !== input.projectId)) {
    throw new NotFoundError("Task", task.id);
  }
  return { taskId: task.id, created, task };
}
