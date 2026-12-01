import { type ReactElement, useEffect, useRef, useState } from "react";
import type { TaskConversationItem } from "../../api/task-conversation";
import { appendedTailRows, tailAnnouncement } from "../../lib/chat-virtual-rows";

/**
 * Speaks a reply that settles at the tail while the reader follows it. The
 * windowed history itself is silent: rows mount as the reader scrolls and
 * earlier pages arrive above, and none of that is news.
 */
export function ChatTailAnnouncer({
  rows,
  followsTail,
}: {
  rows: readonly TaskConversationItem[];
  /** Tail-follow's state as of this render, before the new rows moved anything. */
  followsTail: boolean;
}): ReactElement {
  const [announcement, setAnnouncement] = useState({ text: "", count: 0 });
  const lastIdRef = useRef<string | null>(null);
  const followsTailRef = useRef(followsTail);
  followsTailRef.current = followsTail;

  useEffect(() => {
    const appended = appendedTailRows(lastIdRef.current, rows);
    lastIdRef.current = rows.at(-1)?.id ?? null;
    const text = followsTailRef.current ? tailAnnouncement(appended) : "";
    // A fresh node per reply: a repeated "Done." is a new announcement too.
    if (text) setAnnouncement((previous) => ({ text, count: previous.count + 1 }));
  }, [rows]);

  return (
    <div className="sr-only" aria-live="polite" aria-atomic="true" data-testid="chat-tail-announcer">
      <span key={announcement.count}>{announcement.text}</span>
    </div>
  );
}
