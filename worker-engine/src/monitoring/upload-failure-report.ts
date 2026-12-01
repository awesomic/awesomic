/**
 * One Sentry Issue for every upload the worker refuses or fails, so a client's
 * "my file never uploads" arrives with its cause (issue #5038).
 *
 * The browser files its own event for the same attempt; both carry the same
 * `upload_attempt_id`: the upload-init idempotency key for project files and
 * chat attachments, the message's Idempotency-Key for a Talent chat send.
 *
 * Only facts about the file travel: a trimmed name, extension, declared MIME
 * type and size. Never its bytes, a storage key or a signed URL.
 */
import { randomUUID } from "node:crypto";
import { captureWorkerIssue } from "./sentry.ts";

/** Where on the worker an upload stopped. The browser reports its own stages. */
export type WorkerUploadFailureStage = "upload_init" | "assembly" | "talent_send";

export type UploadTaskKind = "agent" | "talent";

export interface UploadFailureFile {
  name: string;
  mimeType: string | null;
  sizeBytes: number | null;
}

export interface UploadFailure {
  stage: WorkerUploadFailureStage;
  /** A short code (`payload_too_large`, a Marketplace `reason_code`), never free text. */
  reason: string;
  /** An expected refusal is filed at `warning` and pages no one; a fault stays `error`. */
  refused: boolean;
  /** Whose rule refused it, when a refusal: Studio's own check or the Marketplace's answer. */
  refusedBy?: "studio" | "marketplace" | null;
  files: readonly UploadFailureFile[];
  userId?: string | null;
  teamId?: string | null;
  taskKind?: UploadTaskKind | null;
  taskId?: string | null;
  projectId?: string | null;
  chatId?: string | null;
  uploadPurpose?: string | null;
  attemptId?: string | null;
  fileId?: string | null;
  httpStatus?: number | null;
}

export const UPLOAD_FILE_NAME_MAX_CHARS = 120;
const REASON_MAX_CHARS = 80;

/**
 * Keeps the Issue title groupable: lowercase letters, digits and `_ . : -`,
 * at most 80 characters. A reason with nothing usable left is `unknown`.
 */
export function uploadFailureReasonCode(raw: string | null | undefined): string {
  const code = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, REASON_MAX_CHARS);
  return code || "unknown";
}

function fileExtension(name: string): string | null {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return null;
  return name
    .slice(dot + 1)
    .toLowerCase()
    .slice(0, 16);
}

/** The facts one file contributes: a name trimmed to 120 characters, its extension, type and size. */
export function uploadFileFacts(file: UploadFailureFile): Record<string, string | number | null> {
  return {
    file_name: file.name.slice(0, UPLOAD_FILE_NAME_MAX_CHARS),
    file_extension: fileExtension(file.name),
    file_mime_type: file.mimeType,
    file_size_bytes: file.sizeBytes,
  };
}

/** Never throws: a report must not replace the answer or error of the upload it describes. */
export function reportUploadFailure(failure: UploadFailure): void {
  try {
    fileUploadFailure(failure);
  } catch {
    // Observability must never break the work it reports on.
  }
}

function fileUploadFailure(failure: UploadFailure): void {
  const reason = uploadFailureReasonCode(failure.reason);
  const outcome = failure.refused ? "refused" : "failed";
  const first = failure.files[0];
  const title = `Upload ${outcome}: ${failure.stage} ${reason}`;
  captureWorkerIssue(
    // Sentry's Dedupe drops an event whose message equals the previous one's, tags ignored, so two
    // different refused files in a row would arrive as one. The attempt id keeps each distinct;
    // the fingerprint (the title) still groups them into one Issue.
    `${title} · ${failure.attemptId ?? randomUUID()}`,
    {
      upload_stage: failure.stage,
      upload_reason: reason,
      upload_outcome: outcome,
      refused_by: failure.refusedBy ?? null,
      task_kind: failure.taskKind ?? null,
      user_id: failure.userId ?? null,
      team_id: failure.teamId ?? null,
      task_id: failure.taskId ?? null,
      project_id: failure.projectId ?? null,
      chat_id: failure.chatId ?? null,
      upload_purpose: failure.uploadPurpose ?? null,
      upload_attempt_id: failure.attemptId ?? null,
      file_id: failure.fileId ?? null,
      http_status: failure.httpStatus ?? null,
      file_count: failure.files.length,
      ...(first ? uploadFileFacts(first) : {}),
    },
    // One flat entry per file: Sentry cuts nested context objects to `[Object]` past its depth.
    Object.fromEntries(failure.files.map((file, index) => [`file_${index + 1}`, uploadFileFacts(file)])),
    failure.refused ? "warning" : "error",
    title,
  );
}
