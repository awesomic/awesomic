/**
 * Filters for the Agents pipeline reveal + live activity log. These hide
 * low-signal lines the user shouldn't see (bug v27 — internal
 * structured-handoff delimiters, tool-choice self-talk, and raw MCP
 * protocol markers were all leaking into the user-facing chat).
 *
 * Kept in its own module so it can be unit tested without pulling in a
 * large UI subtree — AGENTS.md gotcha #13 (`bun test @/*` alias flakes).
 */

/**
 * True when the snippet is an internal protocol/handoff marker or agent
 * self-talk that adds no value to an end user. Examples hidden:
 *   === VARIANT 0 ===
 *   === UX DESIGN HANDOFF ===
 *   "I don't have a filesystem Write tool…"
 *   "Let me think about this…"
 */
export function isNoisyTextSnippet(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (/^={2,}.*={2,}$/.test(t)) return true;
  // Agent self-talk openers. Model may use straight (`'`) or curly (`\u2019`)
  // apostrophes interchangeably, and may or may not have a space between `I`
  // and the contraction — match all shapes.
  if (/^I['\u2019]?\s*(ll|m)\s+\w/i.test(t)) return true; // "I'll …", "I ll …", "Im …"
  if (/^I\s+(don['\u2019]?t|do not|can['\u2019]?t|cannot|will)\s+\w/i.test(t)) return true;
  if (/^(Let me|I need to|I['\u2019]?ll\s+need to)\b/i.test(t)) return true;
  return false;
}
