/**
 * A passage of a rendered document, kept as the text it quotes plus a little of
 * the text on either side, so it can be found again after the document changes.
 * Offsets index the document's plain text (`element.textContent`); the DOM side
 * lives in `text-quote-dom.ts`.
 */

/** The longest passage a comment can quote. The comment route and its table CHECK hold the same limit. */
export const MAX_ANCHOR_QUOTE_CHARS = 2000;
/** Text kept on each side of the passage. */
const ANCHOR_CONTEXT_CHARS = 32;
/** The most context the server stores on either side. */
const MAX_STORED_CONTEXT_CHARS = 64;
/**
 * A passage at least this long (ignoring whitespace) that occurs once is that
 * passage, whatever its surroundings became. A shorter one, or one that occurs
 * more than once, has to agree with its stored context.
 */
const DISTINCTIVE_QUOTE_CHARS = 20;
/**
 * How many characters of the stored context a match's surroundings must repeat
 * to count as the passage, so one shared letter or full stop is not enough.
 */
const MIN_CONTEXT_AGREEMENT = 3;

export interface TextQuoteAnchor {
  quote: string;
  prefix: string;
  suffix: string;
}

export interface TextOffsets {
  start: number;
  end: number;
}

export type BuiltTextQuote =
  | ({ kind: "ok"; anchor: TextQuoteAnchor } & TextOffsets)
  | { kind: "empty" }
  | { kind: "too_long" };

const WHITESPACE = /\s/;

/** The passage `[start, end)` of `text`, trimmed of whitespace at its edges, with its context. */
export function buildTextQuote(text: string, start: number, end: number): BuiltTextQuote {
  let from = Math.max(0, start);
  let to = Math.min(text.length, end);
  while (from < to && WHITESPACE.test(text.charAt(from))) from += 1;
  while (to > from && WHITESPACE.test(text.charAt(to - 1))) to -= 1;
  if (to <= from) return { kind: "empty" };
  if (to - from > MAX_ANCHOR_QUOTE_CHARS) return { kind: "too_long" };
  return {
    kind: "ok",
    anchor: {
      quote: text.slice(from, to),
      prefix: text.slice(Math.max(0, from - ANCHOR_CONTEXT_CHARS), from),
      suffix: text.slice(to, to + ANCHOR_CONTEXT_CHARS),
    },
    start: from,
    end: to,
  };
}

/**
 * Where the anchored passage is in `text` now, or null when it is gone (the
 * comment is detached). Every occurrence of the quote counts, exact or with its
 * whitespace runs changed, and the one whose surrounding text agrees most with
 * the stored context wins; a tie goes to an exact one, then to the first. When
 * the passage had context and is short or not unique, a match whose surroundings
 * repeat fewer than three characters of it is the same words somewhere else, not
 * the passage: the comment detaches. A long passage that occurs once is found even after the text
 * around it was rewritten.
 */
export function findTextQuote(text: string, anchor: TextQuoteAnchor): TextOffsets | null {
  const quote = collapseWhitespace(anchor.quote).trim();
  if (!quote) return null;
  const candidates: TextOffsets[] = occurrences(text, anchor.quote).map((start) => ({
    start,
    end: start + anchor.quote.length,
  }));
  const exactStarts = new Set(candidates.map((candidate) => candidate.start));
  const { collapsed, origin } = collapseWithOrigin(text);
  for (const at of occurrences(collapsed, quote)) {
    const start = origin[at] ?? 0;
    if (exactStarts.has(start)) continue;
    candidates.push({ start, end: (origin[at + quote.length - 1] ?? 0) + 1 });
  }
  const prefix = stripWhitespace(anchor.prefix);
  const suffix = stripWhitespace(anchor.suffix);
  const distinctive = candidates.length === 1 && stripWhitespace(quote).length >= DISTINCTIVE_QUOTE_CHARS;
  const needsAgreement = (prefix.length > 0 || suffix.length > 0) && !distinctive;
  const edges = documentEdges(text);
  let best: TextOffsets | null = null;
  let bestScore = 0;
  for (const candidate of candidates) {
    const score = contextAgreement(text, candidate, prefix, suffix, edges);
    if (best === null || score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  const required = Math.min(MIN_CONTEXT_AGREEMENT, prefix.length + suffix.length);
  return best && (!needsAgreement || bestScore >= required) ? best : null;
}

/**
 * How many characters of the stored context the text around a match repeats,
 * ignoring whitespace. A side with no stored context agrees when the match sits
 * at that edge of the document too.
 */
function contextAgreement(text: string, at: TextOffsets, prefix: string, suffix: string, edges: TextOffsets): number {
  // Read well past the context, since the text around the match may hold more whitespace.
  const window = (ANCHOR_CONTEXT_CHARS + MAX_STORED_CONTEXT_CHARS) * 2;
  const before = stripWhitespace(text.slice(Math.max(0, at.start - window), at.start));
  const after = stripWhitespace(text.slice(at.end, at.end + window));
  const beforeScore = prefix ? commonSuffixLength(prefix, before) : Number(at.start <= edges.start);
  const afterScore = suffix ? commonPrefixLength(suffix, after) : Number(at.end >= edges.end);
  return beforeScore + afterScore;
}

/** Where the document's text starts and ends, past any whitespace at its edges. */
function documentEdges(text: string): TextOffsets {
  let start = 0;
  let end = text.length;
  while (start < end && WHITESPACE.test(text.charAt(start))) start += 1;
  while (end > start && WHITESPACE.test(text.charAt(end - 1))) end -= 1;
  return { start, end };
}

function occurrences(haystack: string, needle: string): number[] {
  if (!needle) return [];
  const found: number[] = [];
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    found.push(at);
    at = haystack.indexOf(needle, at + 1);
  }
  return found;
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let n = 0;
  while (n < limit && a.charAt(n) === b.charAt(n)) n += 1;
  return n;
}

function commonSuffixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let n = 0;
  while (n < limit && a.charAt(a.length - 1 - n) === b.charAt(b.length - 1 - n)) n += 1;
  return n;
}

function stripWhitespace(value: string): string {
  return value.replace(/\s+/g, "");
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ");
}

let collapsedCache: { text: string; collapsed: string; origin: number[] } | null = null;

/**
 * `text` with each whitespace run as one space, and for each kept character the
 * index it came from. Every comment on a document re-finds its passage in the
 * same text, so the last document's result is kept.
 */
function collapseWithOrigin(text: string): { collapsed: string; origin: number[] } {
  if (collapsedCache?.text === text) return collapsedCache;
  // Collected in arrays and joined once: appending to a string and asking it
  // `endsWith` on every character is quadratic in some engines.
  const kept: string[] = [];
  const origin: number[] = [];
  let lastWasSpace = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i);
    const space = WHITESPACE.test(char);
    if (space && lastWasSpace) continue;
    kept.push(space ? " " : char);
    origin.push(i);
    lastWasSpace = space;
  }
  const collapsed = kept.join("");
  collapsedCache = { text, collapsed, origin };
  return collapsedCache;
}
