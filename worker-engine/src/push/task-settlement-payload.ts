import type { PushTerminalOutcome } from "@/agent/session-finalize.ts";

export const PUSH_TASK_TITLE_MAX_CODE_POINTS = 80;
export const DECLARATIVE_WEB_PUSH_MAGIC = 8030;
export const PUSH_APP_TITLE = "Awesomic";
const PRIVATE_BODY = "Your task has an update.";

const EVENT_BODY: Record<PushTerminalOutcome, string> = {
  needs_input: "Your task needs input.",
  failed: "Your task needs attention.",
  finished: "Your task is finished.",
};

/** Shortens a push line to {@link PUSH_TASK_TITLE_MAX_CODE_POINTS} code points; blank reads as the app name. */
export function truncatePushLine(text: string): string {
  const normalized = text.trim();
  if (!normalized) return PUSH_APP_TITLE;
  const codePoints = Array.from(normalized);
  return codePoints.length <= PUSH_TASK_TITLE_MAX_CODE_POINTS
    ? normalized
    : `${codePoints.slice(0, PUSH_TASK_TITLE_MAX_CODE_POINTS - 1).join("")}…`;
}

/** What one task push shows, on every channel: the native client gets exactly these three. */
export interface TaskPushContent {
  title: string;
  body: string;
  /** Absolute in-origin URL of the task. */
  route: string;
  tag?: string;
}

/** The task's page in the app, the one place every task push opens. */
export function taskPushRoute(taskId: string, publicAppUrl: string): string {
  return new URL(`/tasks/${encodeURIComponent(taskId)}`, publicAppUrl).toString();
}

/** The private copy a push shows when the person hides previews on a locked screen. */
export function privateTaskPushContent(taskId: string, publicAppUrl: string): TaskPushContent {
  return { title: PUSH_APP_TITLE, body: PRIVATE_BODY, route: taskPushRoute(taskId, publicAppUrl) };
}

/** The declarative Web Push payload for any task push. */
export function renderTaskPushPayload(content: TaskPushContent): string {
  const { title, body, route } = content;
  return JSON.stringify({
    web_push: DECLARATIVE_WEB_PUSH_MAGIC,
    notification: { title, body, navigate: route, ...(content.tag ? { tag: content.tag } : {}) },
    // Keep these fields for the deployment window where a cached classic
    // service worker can receive payloads from the newer server.
    title,
    body,
    route,
  });
}

export interface RenderTaskSettlementPayloadInput {
  taskId: string;
  taskTitle: string;
  outcome: PushTerminalOutcome;
  hidePreview: boolean;
  publicAppUrl: string;
}

/** The native client receives only stable display copy and an in-origin route. */
export function renderNativeTaskSettlementPayload(input: RenderTaskSettlementPayloadInput): TaskPushContent {
  if (input.hidePreview) return privateTaskPushContent(input.taskId, input.publicAppUrl);
  return {
    title: truncatePushLine(input.taskTitle),
    body: EVENT_BODY[input.outcome],
    route: taskPushRoute(input.taskId, input.publicAppUrl),
  };
}

export function renderTaskSettlementPayload(input: RenderTaskSettlementPayloadInput): string {
  return renderTaskPushPayload(renderNativeTaskSettlementPayload(input));
}
