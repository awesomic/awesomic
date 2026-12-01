import { updateTaskApi } from "../api/tasks";
import { registerAuthenticatedStateReset } from "../stores/authenticated-state-registry";
import { type TaskRenameMutationToken, useTaskStore } from "../stores/task-store";

const taskRenameSaves = new Map<
  string,
  { queue: Promise<unknown>; inFlight: number; refused: TaskRenameMutationToken[] }
>();

/** All title editors share invocation order and rollback, even across page remounts. */
export async function renameTaskTitle(taskId: string, title: string): Promise<void> {
  const token = useTaskStore.getState().beginTaskRename(taskId, title);
  const saves = taskRenameSaves.get(taskId) ?? { queue: Promise.resolve(), inFlight: 0, refused: [] };
  taskRenameSaves.set(taskId, saves);
  saves.inFlight += 1;
  const save = saves.queue.then(() => {
    // A queued write must never start under a different signed-in person's credentials.
    if (taskRenameSaves.get(taskId) !== saves) throw new DOMException("Rename cancelled", "AbortError");
    return updateTaskApi(taskId, { title });
  });
  saves.queue = save.catch(() => undefined);
  try {
    await save;
    if (token) saves.refused = saves.refused.filter((refused) => refused.generation > token.generation);
  } catch (error) {
    if (taskRenameSaves.get(taskId) === saves) {
      if (token) saves.refused.push(token);
      // A newer optimistic title blocks an older rollback. Once it too is refused,
      // unwind the whole chain so no rejected name remains pending in any task list.
      for (const refused of [...saves.refused].sort((a, b) => b.generation - a.generation)) {
        useTaskStore.getState().rollbackTaskRename(refused);
      }
    }
    throw error;
  } finally {
    saves.inFlight -= 1;
    if (saves.inFlight === 0 && taskRenameSaves.get(taskId) === saves) taskRenameSaves.delete(taskId);
  }
}

registerAuthenticatedStateReset("task-renames", () => taskRenameSaves.clear());
