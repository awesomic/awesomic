/**
 * Paints the passages Markdown comments sit on with the CSS Custom Highlight API,
 * which styles ranges without touching the sanitized document's DOM. The split
 * preview and the fullscreen one can show the same document at once, so each
 * layer registers its own ranges under an owner id and the registry paints the
 * union. Where the API is missing nothing is painted: the pins still mark them.
 */

/** Every passage with a thread. Styled by `::highlight(studio-comment)` in index.css. */
const COMMENT_HIGHLIGHT = "studio-comment";
/** The passage being commented on, or the thread that is selected or focused. */
const ACTIVE_COMMENT_HIGHLIGHT = "studio-comment-active";

interface CommentHighlightRanges {
  passages: readonly AbstractRange[];
  active: readonly AbstractRange[];
}

const owners = new Map<string, CommentHighlightRanges>();

function commentHighlightsSupported(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight === "function";
}

export function setCommentHighlights(ownerId: string, ranges: CommentHighlightRanges): void {
  owners.set(ownerId, ranges);
  paint();
}

export function clearCommentHighlights(ownerId: string): void {
  if (owners.delete(ownerId)) paint();
}

function paint(): void {
  if (!commentHighlightsSupported()) return;
  const passages: AbstractRange[] = [];
  const active: AbstractRange[] = [];
  for (const ranges of owners.values()) {
    passages.push(...ranges.passages);
    active.push(...ranges.active);
  }
  for (const [name, list] of [
    [COMMENT_HIGHLIGHT, passages],
    [ACTIVE_COMMENT_HIGHLIGHT, active],
  ] as const) {
    if (list.length === 0) CSS.highlights.delete(name);
    else CSS.highlights.set(name, new Highlight(...list));
  }
}
