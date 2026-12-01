/** Legacy task-engine values retained for reading the existing tasks.engine column. */

export type TaskEngine = "classic" | "thin";

export const TASK_ENGINES = ["classic", "thin"] as const;

/** The dark default: every task is classic unless explicitly created as thin. */
export const DEFAULT_TASK_ENGINE: TaskEngine = "classic";

export function isTaskEngine(value: unknown): value is TaskEngine {
  return value === "classic" || value === "thin";
}
