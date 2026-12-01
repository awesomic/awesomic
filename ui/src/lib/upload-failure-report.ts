import * as Sentry from "@sentry/react";
import { ApiError } from "../api/client";
import { useAuthStore } from "../stores/auth-store";
import { useBillingStore } from "../stores/billing-store";
import { secureUuid } from "../utils/uuid";
import { UploadTooLargeError } from "./project-files-errors";
import { UploadOverLimitError } from "./upload-limits";

/**
 * One Sentry event for every upload in a prompt composer (agent chat, Talent
 * chat) that does not end in success, including the refusals that never reach
 * the server, so a client's "my file never uploads" arrives with its cause
 * (issue #5038).
 *
 * It is a message, not an exception: the client's `beforeSend` drops every 4xx
 * `ApiError` as routine, and a refused upload is exactly that kind of 4xx.
 * Expected refusals file at `warning`, so they are searchable without paging
 * anyone; faults file at `error`.
 *
 * The worker files its own event for the same attempt under the same
 * `upload_attempt_id`: the upload-init idempotency key for an agent attachment,
 * the message's Idempotency-Key for a Talent send.
 *
 * Only facts about the file travel: a trimmed name, extension, browser MIME
 * type and size. Never its contents or a signed URL.
 */

/** Where the upload stopped, earliest first. */
export type UploadFailureStage =
  | "client_check"
  | "upload_init"
  | "chunk_put"
  | "complete"
  | "assembly"
  | "turn_submit"
  | "talent_send";

export type UploadTaskKind = "agent" | "talent";

/** A `File` fits as is; an attachment already uploaded has no size at hand. */
export interface UploadFailureFile {
  name: string;
  type: string;
  size: number | null;
}

export interface UploadFailure {
  stage: UploadFailureStage;
  /** A short code (`file_too_large`, a Marketplace `reason_code`), never the sentence shown. */
  reason: string;
  /** An expected refusal (`warning`) rather than a fault (`error`). */
  refused: boolean;
  files: readonly UploadFailureFile[];
  taskKind?: UploadTaskKind | null;
  taskId?: string | null;
  projectId?: string | null;
  uploadPurpose?: string | null;
  provider?: string | null;
  attemptId?: string | null;
  fileId?: string | null;
  httpStatus?: number | null;
}

export const UPLOAD_FILE_NAME_MAX_CHARS = 120;
const REASON_MAX_CHARS = 80;

/** Codes about what the file is: the same bytes are refused again, so they are refusals. */
const REFUSED_CODE_PREFIXES = [
  "unsupported_file_type",
  "unsupported_media_type",
  "illustrator_not_pdf_compatible",
  "invalid_svg",
];

/** Keeps the event title groupable: lowercase `a-z 0-9 _ . : -`, at most 80 characters. */
export function uploadFailureReasonCode(raw: string | null | undefined): string {
  const code = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, REASON_MAX_CHARS);
  return code || "unknown";
}

function bodyCode(body: unknown): string | null {
  let value = body;
  // A chunk PUT's XHR keeps the raw response text.
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  // A thrown worker error answers `{ error: <class name>, code: <CODE> }`, so `code` comes
  // before `error`; upload-init's own answers carry only `error: <code>`.
  for (const key of ["reason_code", "reasonCode", "code", "error"]) {
    if (typeof record[key] === "string") return record[key];
  }
  return null;
}

/** The leading code of an internal `Error` (`unsupported_file_type: …`, `upload_failed`), if it is one. */
function messageCode(message: string): string | null {
  const match = /^([a-z][a-z0-9_]{2,60})(?::|$)/.exec(message);
  return match?.[1] ?? null;
}

/**
 * Steps after upload start accepted the file: from here a 4xx answers the chunk protocol between
 * our browser and our worker (a checksum or cursor mismatch, an expired session), never the file.
 */
const AFTER_ACCEPTANCE_STAGES: ReadonlySet<UploadFailureStage> = new Set(["chunk_put", "complete", "assembly"]);

/**
 * The reason, refusal and HTTP status of a failed upload step, read from the
 * error the transport threw. A 4xx answer is a refusal, except after upload
 * start accepted the file (`stage`), where it is a protocol fault; no answer at
 * all, a 5xx or an unknown throw is a fault.
 */
export function describeUploadError(
  error: unknown,
  stage?: UploadFailureStage,
): { reason: string; refused: boolean; httpStatus: number | null } {
  const described = describeTransportError(error);
  // A refusal about the file itself (an unsafe SVG found at assembly) has no HTTP status and stays one.
  if (described.refused && described.httpStatus !== null && stage && AFTER_ACCEPTANCE_STAGES.has(stage)) {
    return { ...described, refused: false };
  }
  return described;
}

function describeTransportError(error: unknown): { reason: string; refused: boolean; httpStatus: number | null } {
  if (error instanceof UploadTooLargeError)
    return { reason: "file_too_large", refused: true, httpStatus: error.status };
  // The browser's own 2 GB ceiling: refused before any request, so there is no status.
  if (error instanceof UploadOverLimitError) return { reason: "file_too_large", refused: true, httpStatus: null };
  if (error instanceof ApiError) {
    if (error.kind === "schema_mismatch")
      return { reason: "schema_mismatch", refused: false, httpStatus: error.status };
    // `status: 0` is the XHR's own failure: no answer ever came (api/files.ts).
    if (error.status === 0) {
      const reason = typeof error.body === "string" && error.body === "aborted" ? "aborted" : "network";
      return { reason, refused: false, httpStatus: null };
    }
    const reason = bodyCode(error.body) ?? `http_${error.status}`;
    return { reason, refused: error.status >= 400 && error.status < 500, httpStatus: error.status };
  }
  if (error instanceof DOMException) {
    // The picked file changed or vanished on disk (moved, deleted, a cloud placeholder): the
    // browser cannot read it, which is about the file, not a fault of ours.
    if (error.name === "NotReadableError" || error.name === "NotFoundError") {
      return { reason: "file_not_readable", refused: true, httpStatus: null };
    }
    // Every caller drops a cancel it asked for before reporting, and the API client ends its own
    // request timeout with a bare abort(), whose default name is AbortError: here that is a timeout.
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return { reason: "timeout", refused: false, httpStatus: null };
    }
    return { reason: uploadFailureReasonCode(error.name), refused: false, httpStatus: null };
  }
  // `fetch` rejects with a TypeError when the request never got an answer.
  if (error instanceof TypeError) return { reason: "network", refused: false, httpStatus: null };
  if (error instanceof Error) {
    const code = messageCode(error.message);
    if (code) {
      return {
        reason: code,
        refused: REFUSED_CODE_PREFIXES.some((prefix) => code.startsWith(prefix)),
        httpStatus: null,
      };
    }
  }
  return { reason: "unexpected_error", refused: false, httpStatus: null };
}

function fileExtension(name: string): string | null {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return null;
  return name
    .slice(dot + 1)
    .toLowerCase()
    .slice(0, 16);
}

function fileFacts(file: UploadFailureFile): Record<string, string | number | null> {
  return {
    file_name: file.name.slice(0, UPLOAD_FILE_NAME_MAX_CHARS),
    file_extension: fileExtension(file.name),
    // An empty browser type is itself the fact worth seeing: the browser could not tell.
    file_mime_type: file.type || "(none)",
    file_size_bytes: file.size,
  };
}

/** Who is uploading, from what the app already holds: nothing is fetched to report a failure. */
function accountFacts(): Record<string, string | null> {
  const user = useAuthStore.getState().user;
  const billing = useBillingStore.getState().status;
  return {
    user_id: user?.id ?? null,
    team_id: user?.teamId ?? null,
    plan: billing?.plan ?? null,
    subscription_status: billing?.status ?? null,
    trial_state: billing?.trial.state ?? null,
  };
}

export function reportUploadFailure(failure: UploadFailure): void {
  try {
    const reason = uploadFailureReasonCode(failure.reason);
    const outcome = failure.refused ? "refused" : "failed";
    const title = `Upload ${outcome} (browser): ${failure.stage} ${reason}`;
    // Sentry's Dedupe drops an event whose message and fingerprint equal the previous one's, tags
    // ignored, so two different files refused in a row would arrive as one. The attempt id keeps
    // each event distinct; the fingerprint (the title alone) still groups them into one Issue.
    const message = `${title} · ${failure.attemptId ?? secureUuid()}`;
    const first = failure.files[0];
    const tags: Record<string, string | number | null> = {
      upload_stage: failure.stage,
      upload_reason: reason,
      upload_outcome: outcome,
      task_kind: failure.taskKind ?? null,
      task_id: failure.taskId ?? null,
      project_id: failure.projectId ?? null,
      upload_purpose: failure.uploadPurpose ?? null,
      provider: failure.provider ?? null,
      upload_attempt_id: failure.attemptId ?? null,
      file_id: failure.fileId ?? null,
      http_status: failure.httpStatus ?? null,
      file_count: failure.files.length,
      ...accountFacts(),
      ...(first ? fileFacts(first) : {}),
    };
    Sentry.withScope((scope) => {
      scope.setLevel(failure.refused ? "warning" : "error");
      scope.setFingerprint([title]);
      for (const [key, value] of Object.entries(tags)) {
        if (value !== null) scope.setTag(key, String(value));
      }
      // One flat entry per file: Sentry cuts nested context objects to `[Object]` past its depth.
      scope.setContext(
        "upload_files",
        Object.fromEntries(failure.files.map((file, index) => [`file_${index + 1}`, fileFacts(file)])),
      );
      Sentry.captureMessage(message);
    });
  } catch {
    // Reporting must never break the upload it reports on.
  }
}
