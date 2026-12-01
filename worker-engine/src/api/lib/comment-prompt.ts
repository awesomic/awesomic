/**
 * The agent prompt a Send to AI turn is built from. Anyone signed in can
 * comment on a publicly shared preview, so each comment reaches the agent
 * marked with where it came from, and its text is JSON-quoted: a comment can
 * never close its own quote or start a line that reads as another comment's
 * header. A comment on a passage of a Markdown document names the passage
 * instead of a point, JSON-quoted the same way.
 */

export interface PromptComment {
  id: string;
  text: string;
  x: number | null;
  y: number | null;
  viewport: string | null;
  target_path: string | null;
  page_slug: string | null;
  /** The passage a Markdown comment sits on; null for a pin on a page. */
  anchor_quote: string | null;
}

export const OUTSIDER_COMMENT_LABEL = "Comment from someone outside the project";
const TEAM_COMMENT_LABEL = "Comment";

export function commentTarget(comment: Pick<PromptComment, "target_path" | "page_slug">): string {
  return comment.target_path ?? (comment.page_slug ? `${comment.page_slug}.html` : "index.html");
}

export function commentMessageContent(comment: PromptComment, outsiders: ReadonlySet<string>): string {
  const label = outsiders.has(comment.id) ? OUTSIDER_COMMENT_LABEL : TEAM_COMMENT_LABEL;
  if (comment.anchor_quote !== null) {
    return `[${label} on ${JSON.stringify(comment.anchor_quote)} in ${commentTarget(comment)}]: ${JSON.stringify(comment.text)}`;
  }
  const coords =
    comment.x !== null && comment.y !== null ? `${Math.round(comment.x)},${Math.round(comment.y)}` : "unknown";
  const viewport = comment.viewport ? ` ${comment.viewport}` : "";
  return `[${label} at ${coords} on ${commentTarget(comment)}${viewport}]: ${JSON.stringify(comment.text)}`;
}

/** Several pins addressed together in one turn. */
export function batchCommentMessageContent(comments: PromptComment[], outsiders: ReadonlySet<string>): string {
  if (comments.length === 1 && comments[0]) return commentMessageContent(comments[0], outsiders);
  const lines = comments.map((c, i) => `${i + 1}. ${commentMessageContent(c, outsiders)}`);
  return `Please address these ${comments.length} comments together:\n${lines.join("\n")}`;
}

/** The sender's own composer instruction first, then the pins it references. */
export function commentMessageWithPrompt(
  message: string,
  comments: PromptComment[],
  outsiders: ReadonlySet<string>,
): string {
  const label = comments.length === 1 ? "Referenced comment" : "Referenced comments";
  const lines = comments.map((c, i) =>
    comments.length === 1 ? commentMessageContent(c, outsiders) : `${i + 1}. ${commentMessageContent(c, outsiders)}`,
  );
  return `${message}\n\n${label}:\n${lines.join("\n")}`;
}
