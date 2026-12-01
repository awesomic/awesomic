import type { AgentEventPayload } from "../api/agent-session";
import type { Task } from "../stores/task-store";

/**
 * A project's chats, newest activity first. Both surfaces that list them — the
 * project page's Chats tab and the split panel a chat can open beside itself —
 * read the same task store, so they derive the list here instead of keeping two
 * copies that drift apart the first time this gains a filter.
 */
export function selectProjectChats<T extends Pick<Task, "projectId" | "lastActivityAt" | "createdAt">>(
  tasks: readonly T[],
  projectId: string | null | undefined,
): T[] {
  if (!projectId) return [];
  return tasks
    .filter((task) => task.projectId === projectId)
    .sort((a, b) => Date.parse(b.lastActivityAt ?? b.createdAt) - Date.parse(a.lastActivityAt ?? a.createdAt));
}

/**
 * The store holds the viewer's own team's chats, so a shared project's chats
 * filed under another team arrive only through the project's own list. The
 * store copy of a chat wins: it carries live updates the snapshot lacks.
 */
export function mergeProjectChats<T extends Pick<Task, "id" | "projectId" | "lastActivityAt" | "createdAt">>(
  storeTasks: readonly T[],
  projectTasks: readonly T[],
  projectId: string | null | undefined,
): T[] {
  const live = new Set(storeTasks.map((task) => task.id));
  return selectProjectChats([...storeTasks, ...projectTasks.filter((task) => !live.has(task.id))], projectId);
}

/**
 * Starred chats first, each group keeping the order it arrived in (newest
 * activity first). `pinnedOf` answers for one chat, so the caller decides which
 * source wins — a star just toggled here, or the server's answer.
 */
export function orderPinnedFirst<T extends Pick<Task, "id">>(
  tasks: readonly T[],
  pinnedOf: (task: T) => boolean,
): Array<T & { pinned: boolean }> {
  const pinned: Array<T & { pinned: boolean }> = [];
  const rest: Array<T & { pinned: boolean }> = [];
  for (const task of tasks) {
    if (pinnedOf(task)) pinned.push({ ...task, pinned: true });
    else rest.push({ ...task, pinned: false });
  }
  return [...pinned, ...rest];
}

/**
 * The user row that starts a cross-chat delivery turn. The labeled note the
 * other chat's agent posted is the message people read; this row only carries
 * the same text to the agent and anchors its turn, so it is never drawn as a
 * bubble the person typed. Mirrors `isProjectChatDeliveryInput` in
 * `worker-engine/src/projects/project-chat-delivery-input.ts`, which keeps the
 * row out of the reloaded transcript.
 */
export function isProjectChatDeliveryInput(
  payload: Pick<Extract<AgentEventPayload, { type: "message" }>, "role" | "projectChatDeliveryDepth">,
): boolean {
  const depth = payload.projectChatDeliveryDepth;
  return payload.role === "user" && typeof depth === "number" && Number.isInteger(depth) && depth > 0;
}
