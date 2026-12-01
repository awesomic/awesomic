import { trendCaseDescription } from "./trend-submission-media";

/** Sentences a card shows from a trend's description. */
const SNIPPET_SENTENCES = 2;
/** Hard cap so a description without punctuation never ships a wall of text; the card clamps to two lines. */
const TREND_SNIPPET_MAX_CHARS = 240;

/** A sentence ends at . ! ? or … (plus closing quotes/brackets) followed by whitespace or the end. */
const SENTENCE_END = /[.!?…]+["'”’)\]]*(?=\s|$)/g;

/**
 * The first two sentences of a trend's description as one line of plain text,
 * for the card. Whitespace (including newlines) collapses to single spaces.
 * Text without sentence punctuation is used whole, cut at a word boundary to
 * the character cap. Returns null when there is no description.
 */
export function trendDescriptionSnippet(item: { metadata?: Record<string, unknown> | null }): string | null {
  const description = trendCaseDescription(item);
  if (!description) return null;
  const text = description.replace(/\s+/g, " ").trim();
  if (!text) return null;

  let end = text.length;
  let sentences = 0;
  for (const match of text.matchAll(SENTENCE_END)) {
    sentences += 1;
    if (sentences === SNIPPET_SENTENCES) {
      end = match.index + match[0].length;
      break;
    }
  }
  const snippet = text.slice(0, end);
  if (snippet.length <= TREND_SNIPPET_MAX_CHARS) return snippet;

  const cut = snippet.slice(0, TREND_SNIPPET_MAX_CHARS);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}
