import type { CommentStatus } from "@/api/types";
import { findTextQuote, type TextOffsets } from "@/lib/text-quote-anchor";
import type { CommentFilter } from "@/stores/comment-store";

interface PassageThread {
  id: string;
  anchorQuote?: string | null;
  anchorPrefix?: string | null;
  anchorSuffix?: string | null;
}

/**
 * Where each thread's passage is in the document's text now; a thread whose
 * passage the text no longer holds is detached. An empty document holds none.
 */
export function locatePassages(
  text: string,
  threads: readonly PassageThread[],
): { located: Map<string, TextOffsets>; detached: string[] } {
  const located = new Map<string, TextOffsets>();
  const detached: string[] = [];
  for (const thread of threads) {
    const found = findTextQuote(text, {
      quote: thread.anchorQuote ?? "",
      prefix: thread.anchorPrefix ?? "",
      suffix: thread.anchorSuffix ?? "",
    });
    if (found) located.set(thread.id, found);
    else detached.push(thread.id);
  }
  return { located, detached };
}

export interface MarkdownCommentPaintInput {
  /** Root passage threads of the document, in the order they were left. */
  threads: readonly { id: string; status: CommentStatus }[];
  /** The threads whose passage the document still holds. */
  located: { has(id: string): boolean };
  filter: CommentFilter;
  /** Comment mode is on. */
  interactive: boolean;
  selectedId: string | null;
  focusedId: string | null;
  /** A new comment is being written on a passage the document holds. */
  hasLocatedDraft: boolean;
}

export interface MarkdownCommentPaint {
  /** The threads the list being shown holds; a pin's number is its place here. */
  listed: string[];
  /** Threads that get a pin in the gutter. */
  pinIds: string[];
  /** Passages painted as having a thread. */
  passageIds: string[];
  /** Passages painted as the one being looked at. */
  activeIds: string[];
  /** Paint the passage of the comment being written. */
  paintDraft: boolean;
}

/**
 * What the Markdown comment layer paints. Nothing paints with comment mode off.
 * In comment mode only threads in the list being shown (open or resolved, as the
 * panel) paint, so a thread that is resolved, deleted or detached loses its pin
 * and its highlight at once, even while it is still selected or focused. A draft
 * paints only while the document holds its passage.
 */
export function markdownCommentPaint({
  threads,
  located,
  filter,
  interactive,
  selectedId,
  focusedId,
  hasLocatedDraft,
}: MarkdownCommentPaintInput): MarkdownCommentPaint {
  const listed = threads
    .filter((t) => located.has(t.id) && (filter === "resolved" ? t.status === "resolved" : t.status !== "resolved"))
    .map((t) => t.id);
  if (!interactive) return { listed, pinIds: [], passageIds: [], activeIds: [], paintDraft: false };
  const isListed = (id: string | null): id is string => id !== null && listed.includes(id);
  const activeIds = [...new Set([selectedId, focusedId].filter(isListed))];
  return { listed, pinIds: listed, passageIds: listed, activeIds, paintDraft: hasLocatedDraft };
}
