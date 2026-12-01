import type { ProjectMessage } from "@/api/projects";

export function getVisibleProjectMessages(
  messages: readonly ProjectMessage[],
  activeTaskId: string | null | undefined,
): ProjectMessage[] {
  if (!activeTaskId) return [...messages];
  return messages.filter((message) => message.taskId === activeTaskId);
}
