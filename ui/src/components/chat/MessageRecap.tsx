import type { ReactElement } from "react";
import { useMessageRecap } from "../../stores/message-recap-store";

/**
 * Studio's tiny "Done / Next" recap under an agent reply that closes a long
 * stretch of chat.
 * Deliberately quiet: a small label and muted italic text that inherit the
 * chat font, so it reads as a footnote to the reply, not a second message.
 */
export function MessageRecap({ recap }: { recap: string }): ReactElement {
  return (
    <aside
      data-testid="message-recap"
      aria-label="Recap"
      className="mt-2 max-w-prose border-l-2 border-border pl-3 text-sm leading-relaxed text-muted-foreground"
    >
      <span className="mr-1.5 text-xs font-medium not-italic text-foreground/70">
        <span aria-hidden>~ </span>Recap
      </span>
      <span className="italic">{recap}</span>
    </aside>
  );
}

/** The recap slot under one assistant reply: stored recap, else the live one, else nothing. */
export function MessageRecapSlot({
  messageId,
  stored,
}: {
  messageId: string;
  stored?: string | undefined;
}): ReactElement | null {
  const recap = useMessageRecap(messageId, stored);
  return recap ? <MessageRecap recap={recap} /> : null;
}
