/**
 * Which composer a task page shows under its conversation: `chat` is the chat v1
 * composer of a person's task, `assigned` main's Message / Ask AI composer.
 */
export type TaskComposerChoice = "waiting" | "chat" | "assigned" | "agent";

/**
 * A task page picks its composer from the task it shows. Under chat v1 nothing that
 * carries a model renders while the task's metadata is still loading: a person's task
 * opened right after it was created would otherwise flash the agent bar with the
 * viewer's favourite model, and a person's task then gets the chat composer. A lookup
 * that settled without metadata (a failed fetch) falls back to the agent bar, as main
 * does. Without the flag the page keeps main's choice (assigned or agent).
 */
export function resolveTaskComposer({
  chatV1,
  taskMetadataSettled,
  assigned,
}: {
  chatV1: boolean;
  /** The task's metadata loaded, or its lookup ended without it. */
  taskMetadataSettled: boolean;
  assigned: boolean;
}): TaskComposerChoice {
  if (chatV1 && !taskMetadataSettled) return "waiting";
  if (!assigned) return "agent";
  return chatV1 ? "chat" : "assigned";
}
