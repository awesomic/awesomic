import type { ReactElement } from "react";
/**
 * A phone has no toolbar to carry upload/queue status and accessible errors.
 * `blocking` shows the line on every viewport: a failed attachment that keeps
 * Send disabled is explained in full, never truncated into the toolbar or left
 * to a hover tooltip.
 */
export function ComposerStatusLine({
  mobile,
  text,
  error,
  blocking = false,
}: {
  mobile: boolean;
  text: string;
  error: string | null;
  blocking?: boolean;
}): ReactElement | null {
  if ((!mobile && !blocking) || !text) return null;
  return error ? (
    <p className="px-1 pt-1.5 text-studio-chat-meta text-error" role="alert">
      {text}
    </p>
  ) : (
    <output className="block px-1 pt-1.5 text-studio-chat-meta text-muted-foreground">{text}</output>
  );
}

/** Why Send is disabled while a failed attachment sits in the composer. */
export function attachmentBlockedText(reason: string): string {
  return `${reason} Remove the file to send.`;
}

export function composerStatusText(
  error: string | null,
  attachmentError: string | null,
  uploading: boolean,
  queuedId: string | null,
  sending: boolean,
  running: boolean,
  queuedCount: number,
): string {
  return error
    ? error
    : attachmentError
      ? attachmentBlockedText(attachmentError)
      : uploading
        ? "Uploading attachments..."
        : queuedId
          ? "Sending queued message..."
          : sending
            ? running
              ? "Queueing..."
              : "Sending..."
            : queuedCount > 0
              ? `${queuedCount} queued for next turn`
              : "";
}
