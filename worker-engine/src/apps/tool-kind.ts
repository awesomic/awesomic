/**
 * Whether an app tool only reads, from the hint tags Composio publishes on
 * each tool. Read = `readOnlyHint` and none of the change hints. Anything
 * else — a change hint, an unknown mix, no tags at all — is a write: a tool
 * we cannot prove harmless is never retried, and a call that got no answer
 * reports an unknown outcome (fails closed).
 */

const READ_ONLY_HINT = "readOnlyHint";
/** Hints that mark a tool as changing something in the app. */
const CHANGE_HINTS = ["createHint", "updateHint", "destructiveHint"] as const;

type AppToolKind = "read" | "write";

export function classifyAppTool(tags: readonly string[] | null | undefined): AppToolKind {
  if (!tags?.includes(READ_ONLY_HINT)) return "write";
  return CHANGE_HINTS.some((hint) => tags.includes(hint)) ? "write" : "read";
}
