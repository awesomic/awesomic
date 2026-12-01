import type { PromptAttachment } from "../api/agent-session";
import { type SendMessageInput, type SendMessageOptions, sendMessage } from "../api/agent-session";
import { describeUploadError, reportUploadFailure, type UploadTaskKind } from "./upload-failure-report";

/**
 * A turn that carried attachments and was not accepted: the last step of their upload
 * (issue #5038), filed under the turn's idempotency key. A turn without files is not an upload.
 */
export function reportTurnWithFilesFailure(failure: {
  error: unknown;
  attachments: readonly PromptAttachment[];
  taskKind: UploadTaskKind;
  taskId: string | null;
  provider?: string | null;
  idempotencyKey: string | null;
}): void {
  if (failure.attachments.length === 0) return;
  reportUploadFailure({
    stage: "turn_submit",
    ...describeUploadError(failure.error),
    files: failure.attachments.map((attachment) => ({
      name: attachment.name,
      type: attachment.mimeType ?? "",
      size: null,
    })),
    taskKind: failure.taskKind,
    taskId: failure.taskId,
    provider: failure.provider ?? null,
    attemptId: failure.idempotencyKey,
    fileId: failure.attachments[0]?.fileId ?? null,
  });
}

/** `sendMessage` for a prompt composer: a refused turn with attachments is reported, then rethrown unchanged. */
export async function sendMessageReportingFiles(input: SendMessageInput, options: SendMessageOptions = {}) {
  try {
    return await sendMessage(input, options);
  } catch (error) {
    reportTurnWithFilesFailure({
      error,
      attachments: input.attachments ?? [],
      taskKind: "agent",
      taskId: input.taskId,
      provider: input.provider ?? null,
      idempotencyKey: options.idempotencyKey ?? null,
    });
    throw error;
  }
}
