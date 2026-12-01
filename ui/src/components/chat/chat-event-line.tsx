import type { ReactElement } from "react";
import { formatLocalClock } from "../../lib/local-time";

/** One quiet sentence for something that happened in the chat, with its local time. */
export function ChatEventLine({ text, createdAt }: { text: string; createdAt: string }): ReactElement {
  return <p className="py-1 text-center text-xs text-muted-foreground">{`${text} · ${formatLocalClock(createdAt)}`}</p>;
}
