import type { PromptAttachment } from "@/api/agent-session";
import { ApiError } from "@/api/client";
import { createHumanBrief, sendHumanBriefMessage } from "@/api/human-task";
import { reportTurnWithFilesFailure } from "@/lib/send-message-reporting-files";

/**
 * A brief create the worker answered with a definite refusal (a 4xx other than a timeout) stored
 * nothing. Anything else (no response, a 5xx, an unreadable body) may have created the brief.
 */
export function talentBriefCreateRefused(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.kind === "http" &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408
  );
}

/**
 * Starts a Human task from the new-task composer: creates the brief in the project, addressed to the
 * picked talent (or Best match), then sends the client's text as its first message. The message key
 * derives from the brief key, so a retried send stays one message.
 */
export async function sendTalentBrief({
  projectId,
  idempotencyKey,
  preferredTalentId,
  taskTypeId,
  body,
  uploads,
  workItemId,
  plannerDescription,
  onCreated,
}: {
  projectId: string;
  /** Called once the brief exists, so a later failure is known to have left one behind. */
  onCreated?: () => void;
  workItemId?: string;
  /** Planner mode (#5162): the description confirmed after the type; the message is the request itself. */
  plannerDescription?: string;
  idempotencyKey: string;
  /** One of the client's past talents; null is Best match. */
  preferredTalentId: string | null;
  /** The task type the client picked on /new; null leaves the choice to the briefing agent. */
  taskTypeId: string | null;
  body: string;
  uploads: PromptAttachment[];
}): Promise<{ taskId: string; sessionId: string; held: boolean }> {
  const created = await createHumanBrief(
    projectId,
    idempotencyKey,
    taskTypeId,
    preferredTalentId,
    workItemId,
    plannerDescription,
  );
  onCreated?.();
  // A new create attempt may adopt an existing draft; preserve its original text.
  // Same-key needs_input receipt retries keep the stable send key for a failed first send.
  if (created.reused || created.state !== "needs_input")
    return { taskId: created.taskId, sessionId: created.sessionId, held: created.state === "on_hold" };
  const sendKey = `${idempotencyKey}:initial`;
  const accepted = await sendHumanBriefMessage(created.taskId, body, uploads, sendKey).catch((error: unknown) => {
    reportTurnWithFilesFailure({
      error,
      attachments: uploads,
      taskKind: "talent",
      taskId: created.taskId,
      idempotencyKey: sendKey,
    });
    throw error;
  });
  return { taskId: created.taskId, sessionId: accepted.sessionId, held: accepted.held === "billing" };
}
