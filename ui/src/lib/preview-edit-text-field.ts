/**
 * Pure helpers for the visual editor's text-content field (§52 / §71).
 *
 * The field edits only the *core* of a text node while re-wrapping the node's
 * original leading/trailing whitespace on commit, so the source layout is
 * preserved. The tricky part is the displayed value: it must strip exactly the
 * original affixes (by length) and never re-derive whitespace from the current
 * value — otherwise a space the user just typed at the end is re-classified as
 * trailing and disappears on the next render (the §71 "typed spaces vanish" bug).
 */

/** Split a raw text-node run into leading/trailing whitespace + trimmed core. */
export function splitWhitespace(raw: string): { lead: string; core: string; trail: string } {
  const lead = raw.match(/^\s*/)?.[0] ?? "";
  const trail = raw.match(/\s*$/)?.[0] ?? "";
  const core = raw.slice(lead.length, raw.length - trail.length);
  return { lead, core, trail };
}

/**
 * The value to show in the text field. `currentRaw` (the stored edit, if any) is
 * always `lead + typed + trail`, so we recover `typed` verbatim by slicing off
 * the original affix *lengths* — preserving every space the user typed, including
 * trailing ones. With no edit yet, show the original core.
 */
export function textFieldDisplay(original: string, currentRaw: string | undefined): string {
  const { lead, core, trail } = splitWhitespace(original);
  if (currentRaw === undefined) return core;
  // Clamp the end so a degenerate `currentRaw` (shorter than the affixes) can't
  // produce an inverted/negative slice range.
  return currentRaw.slice(lead.length, Math.max(lead.length, currentRaw.length - trail.length));
}

/** One text change the editor couldn't persist, reduced to its intent. */
interface TextChange {
  originalText: string;
  value: string;
}

/** Collapse internal whitespace + trim, so a run with newlines/tabs stays a
 *  single readable instruction line in the agent message. */
function normalizeForMessage(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * The edits that represent a *real* text change (non-empty, actually different
 * after trimming). Both the "N couldn't be saved" toast count and the agent
 * message derive from this one set so they never disagree.
 */
export function meaningfulTextChanges(edits: readonly TextChange[]): TextChange[] {
  return edits.filter((e) => e.originalText.trim() && e.value.trim() && e.value.trim() !== e.originalText.trim());
}

/** Re-wrap the user's typed core with the original node's leading/trailing whitespace. */
export function wrapWithOriginalAffixes(original: string, typed: string): string {
  const { lead, trail } = splitWhitespace(original);
  return `${lead}${typed}${trail}`;
}

/**
 * Compose the chat message for "Ask the agent to change it" (§71 option E) from
 * the text edits that couldn't be persisted directly. Only real changes are
 * included (non-empty, actually different); returns null when there's nothing to
 * ask, so the caller can hide the affordance.
 */
export function buildAgentTextEditRequest(edits: readonly TextChange[]): string | null {
  const changes = meaningfulTextChanges(edits);
  if (changes.length === 0) return null;
  const lines = changes.map(
    (e) => `- Change "${normalizeForMessage(e.originalText)}" to "${normalizeForMessage(e.value)}"`,
  );
  return `Please update the page text:\n${lines.join("\n")}`;
}
