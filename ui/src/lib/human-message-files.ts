/**
 * The files a Talent task chat message may carry, checked in the composer before any byte is sent.
 * It mirrors the worker's human-message reader (`marketplace/human-message-files.ts`), which checks the same rules
 * again and has the final word; a parity test keeps the limits equal. Any file type is accepted, as the Marketplace does.
 */
import { describeUploadError, reportUploadFailure } from "./upload-failure-report";

export const HUMAN_MESSAGE_MAX_FILES = 10;
export const HUMAN_MESSAGE_MAX_FILE_BYTES = 25 * 1024 * 1024;
export const HUMAN_MESSAGE_MAX_TOTAL_BYTES = 95 * 1024 * 1024;

/**
 * Image types every browser Studio runs in can draw, so a chat image of one of these opens in the
 * preview. Any other image (HEIC from an iPhone, a Photoshop file, AVIF that older Safari cannot
 * draw) downloads instead, so the preview never opens empty.
 */
const BROWSER_PREVIEWABLE_IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/svg+xml",
]);

export function canPreviewHumanFileImage(mime: string): boolean {
  return BROWSER_PREVIEWABLE_IMAGE_TYPES.has(mime.toLowerCase());
}

const MAX_REFUSALS_SHOWN = 3;

function megabytes(bytes: number): number {
  return bytes / (1024 * 1024);
}

/** The codes the worker refuses a file with (`HumanMessageFileRefusalCode`), here before it is sent. */
export type HumanMessageFileRefusalCode = "too_many_files" | "empty_file" | "file_too_large" | "request_too_large";

function refusalCode(file: File, count: number, total: number): HumanMessageFileRefusalCode | null {
  if (count >= HUMAN_MESSAGE_MAX_FILES) return "too_many_files";
  if (file.size === 0) return "empty_file";
  if (file.size > HUMAN_MESSAGE_MAX_FILE_BYTES) return "file_too_large";
  if (total + file.size > HUMAN_MESSAGE_MAX_TOTAL_BYTES) return "request_too_large";
  return null;
}

function refusalSentence(file: File, code: HumanMessageFileRefusalCode): string {
  switch (code) {
    case "too_many_files":
      return `“${file.name}” didn't fit: a message can carry up to ${HUMAN_MESSAGE_MAX_FILES} files. Send it in another message.`;
    case "empty_file":
      return `“${file.name}” is empty.`;
    case "file_too_large":
      return `“${file.name}” is larger than ${megabytes(HUMAN_MESSAGE_MAX_FILE_BYTES)} MB.`;
    case "request_too_large":
      return `“${file.name}” didn't fit: files in one message can add up to ${megabytes(HUMAN_MESSAGE_MAX_TOTAL_BYTES)} MB.`;
  }
}

/**
 * Adds picked files to the ones already attached. Files that cannot be sent stay out, each with
 * its reason for the composer to show and its code for the failure report; the rest are kept.
 */
export function addHumanMessageFiles(
  current: readonly File[],
  picked: readonly File[],
): { files: File[]; refusals: string[]; refused: Array<{ file: File; reason: HumanMessageFileRefusalCode }> } {
  const files = [...current];
  const refused: Array<{ file: File; reason: HumanMessageFileRefusalCode }> = [];
  let total = files.reduce((sum, file) => sum + file.size, 0);
  for (const file of picked) {
    const reason = refusalCode(file, files.length, total);
    if (reason) {
      refused.push({ file, reason });
    } else {
      files.push(file);
      total += file.size;
    }
  }
  const refusals = refused.map(({ file, reason }) => refusalSentence(file, reason));
  // A dropped folder of hundreds of files must not bury the composer under its reasons.
  if (refusals.length > MAX_REFUSALS_SHOWN + 1) {
    const more = refusals.length - MAX_REFUSALS_SHOWN;
    return {
      files,
      refused,
      refusals: [...refusals.slice(0, MAX_REFUSALS_SHOWN), `${more} more files were left out.`],
    };
  }
  return { files, refused, refusals };
}

/**
 * Files one Sentry event per refusal reason for files the Talent chat composer left out, or
 * could not take at all (`composer_disabled`), before any byte was sent (issue #5038).
 */
export function reportHumanMessageFilesRefused(
  taskId: string,
  refused: ReadonlyArray<{ file: File; reason: string }>,
): void {
  const byReason = new Map<string, File[]>();
  for (const { file, reason } of refused) byReason.set(reason, [...(byReason.get(reason) ?? []), file]);
  for (const [reason, files] of byReason) {
    reportUploadFailure({ stage: "client_check", reason, refused: true, files, taskKind: "talent", taskId });
  }
}

const reportedSendFailures = new Set<string>();
const MAX_REMEMBERED_SEND_FAILURES = 500;

/**
 * A Talent chat message with files that did not go out, filed under its Idempotency-Key: the
 * worker's own event for the same send carries the same key (issue #5038).
 */
export function reportHumanMessageSendFailure(
  taskId: string,
  files: readonly File[],
  idempotencyKey: string,
  error: unknown,
): void {
  if (files.length === 0) return;
  const described = describeUploadError(error);
  // A passing failure is resent automatically under the same key: one report per key and reason,
  // not one per attempt, while a different answer on a later attempt still reaches Sentry.
  const seen = `${idempotencyKey}\u0000${described.reason}`;
  if (reportedSendFailures.has(seen)) return;
  if (reportedSendFailures.size >= MAX_REMEMBERED_SEND_FAILURES) reportedSendFailures.clear();
  reportedSendFailures.add(seen);
  reportUploadFailure({
    stage: "talent_send",
    ...described,
    files,
    taskKind: "talent",
    taskId,
    attemptId: idempotencyKey,
  });
}

/** The words an HTML fragment shows; an `<img>` alone shows none. */
function visibleHtmlText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, "")
    .replace(/&nbsp;|&#160;/gi, " ")
    .trim();
}

/**
 * The files a paste should attach. Copying cells or a paragraph from Excel, Numbers or Word puts
 * the text formatted (HTML that shows the words, or RTF beside plain text) and a picture of it on
 * the clipboard: that is text, and the picture must not replace it. A file copied in Finder or
 * Explorer carries only its name as plain text, an image copied in a browser an `<img>` tag
 * (Firefox and Safari add its address as plain text), and a picture copied from Word or Outlook
 * RTF and an `<img>` with no plain text, so those attach.
 */
export function pastedHumanMessageFiles(clipboard: Pick<DataTransfer, "files" | "getData">): File[] {
  if (clipboard.files.length === 0) return [];
  const formattedText =
    (clipboard.getData("text/rtf") !== "" && clipboard.getData("text/plain").trim() !== "") ||
    visibleHtmlText(clipboard.getData("text/html")) !== "";
  return formattedText ? [] : [...clipboard.files];
}
