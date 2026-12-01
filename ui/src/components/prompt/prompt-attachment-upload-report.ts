import { describeUploadError, reportUploadFailure } from "../../lib/upload-failure-report";
import { uploadFailureTrace } from "../../lib/upload-file";
import type { PromptAttachmentUploadPurpose } from "./use-prompt-attachment-uploads";

/**
 * Sentry reports for prompt-composer attachments that did not upload (issue #5038), kept apart
 * from the upload queue in `use-prompt-attachment-uploads.ts`, which only calls them.
 */

/**
 * A send can wait on an upload the composer started on its own: both share one promise, so both
 * see the same rejection. It is one failure and is reported once.
 */
const reportedUploadErrors = new WeakSet<object>();
/** Files already reported as picked with no project, across the composer's add and send. */
const reportedWithoutProject = new WeakSet<File>();

export function reportAttachmentUploadFailure(
  file: File,
  error: unknown,
  context: {
    projectId: string;
    taskId: string | null;
    purpose: PromptAttachmentUploadPurpose;
    signal?: AbortSignal;
  },
): void {
  if (context.signal?.aborted) return;
  if (error !== null && typeof error === "object") {
    if (reportedUploadErrors.has(error)) return;
    reportedUploadErrors.add(error);
  }
  const trace = uploadFailureTrace(error);
  const stage = trace?.stage ?? "upload_init";
  reportUploadFailure({
    stage,
    ...describeUploadError(error, stage),
    files: [file],
    taskKind: context.purpose === "chat_attachment" ? "agent" : null,
    taskId: context.taskId,
    projectId: context.purpose === "private_chat_file" ? null : context.projectId,
    uploadPurpose: context.purpose,
    attemptId: trace?.attemptId ?? null,
    fileId: trace?.fileId ?? null,
  });
}

/** A composer with files and no project: the files are refused before anything is sent. */
export function reportAttachmentsWithoutProject(files: readonly File[], taskId: string | null): void {
  const unreported = files.filter((file) => !reportedWithoutProject.has(file));
  if (unreported.length === 0) return;
  for (const file of unreported) reportedWithoutProject.add(file);
  reportUploadFailure({
    stage: "client_check",
    reason: "no_project_selected",
    refused: true,
    files: unreported,
    taskKind: "agent",
    taskId,
  });
}
