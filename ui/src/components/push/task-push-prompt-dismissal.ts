import { STORAGE_KEYS } from "../../lib/storage-keys";

// The task notification nudge asks each user once on this device. Either answer is
// final; Agent Settings owns every later change.

function readAnsweredUserIds(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEYS.taskPushPromptAnswers) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function hasAnsweredTaskPushPrompt(userId: string): boolean {
  return readAnsweredUserIds().includes(userId);
}

export function rememberTaskPushPromptAnswer(userId: string): void {
  const answered = readAnsweredUserIds();
  if (answered.includes(userId)) return;
  try {
    localStorage.setItem(STORAGE_KEYS.taskPushPromptAnswers, JSON.stringify([...answered, userId]));
  } catch {
    return;
  }
}
