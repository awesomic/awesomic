import type { WorkItem } from "@/api/chat-v1-types";
import type { WorkItemDetail } from "@/api/work-items";

/** Mirrors the server's `HUMAN_ASSIGNEE_KINDS_SQL`: a teammate, a chosen talent, or a match pending. */
const HUMAN_ASSIGNEE_KINDS: ReadonlySet<WorkItem["assigneeKind"]> = new Set(["person", "talent", "match"]);

/** True when a person holds the task: it archives on both sides, never as a bare work-item untrack. */
export function isPersonHeldTask(item: Pick<WorkItem, "assigneeKind">): boolean {
  return HUMAN_ASSIGNEE_KINDS.has(item.assigneeKind);
}

/** The chat a person's task archives through, or null when an agent holds the task. */
export function humanArchiveChatId(detail: WorkItemDetail | null): string | null {
  if (!detail || !isPersonHeldTask(detail.workItem)) return null;
  const primary = detail.chats.find((chat) => chat.role === "primary" && !chat.unlinkedAt);
  return primary?.chatId ?? detail.workItem.id;
}
