import type { ReactElement, ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * The one shape of "something a worker delivered": the preview first, a short note under it, then a
 * single row with the person's answer on the left and the card's own actions on the right, and
 * anything further (next steps) last. The Talent chat's update card and the Agent chat's result card
 * both draw it, so a reply to either reads the same. Every slot is optional and an absent one leaves
 * no gap; the card decides what goes in each.
 */
export function UpdateCard({
  label,
  preview,
  note,
  feedback,
  actions,
  footer,
  className,
  testId,
}: {
  /** The card's accessible name. */
  label: string;
  /** What was delivered: an image, a page, files. */
  preview?: ReactNode;
  /** A short written note from the sender. */
  note?: ReactNode;
  /** The person's answer to it (Like / Request changes, or a thumbs pair). */
  feedback?: ReactNode;
  /** The card's own buttons, kept at the row's right edge. */
  actions?: ReactNode;
  /** Anything under the row. */
  footer?: ReactNode;
  className?: string;
  testId?: string;
}): ReactElement {
  const hasRow = Boolean(feedback) || Boolean(actions);
  return (
    <section aria-label={label} data-testid={testId} className={cn("flex w-full min-w-0 flex-col gap-2", className)}>
      {preview}
      {note}
      {hasRow ? (
        <div className="flex flex-wrap items-center gap-2">
          {feedback}
          {actions ? <div className="ml-auto flex items-center gap-2">{actions}</div> : null}
        </div>
      ) : null}
      {footer}
    </section>
  );
}
