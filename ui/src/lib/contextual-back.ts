/**
 * Contextual back navigation for the Skills / Agent Tools pages.
 *
 * When the user opens Skills or Tools from inside a task/project/recents view,
 * the originating path is passed via `location.state.from`. These pages then
 * render a back-arrow that returns there. Reached directly (no contextual
 * source) the back-arrow is hidden.
 */
const BACK_PREFIXES = ["/tasks/", "/agent-v2/", "/projects/", "/recents"] as const;

export function isContextualSource(from: unknown): from is string {
  return typeof from === "string" && BACK_PREFIXES.some((prefix) => from.startsWith(prefix));
}

/** Returns the path to navigate back to, or null when there's no contextual source. */
export function contextualBackPath(state: unknown): string | null {
  const from = (state as { from?: unknown } | null)?.from;
  return isContextualSource(from) ? from : null;
}
