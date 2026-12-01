/**
 * Links in a Talent task chat message. Studio sends the Marketplace plain text only (it does not
 * sanitize HTML on write), so a link travels as `[label](url)` or a bare address, and the
 * Marketplace turns it into an anchor after escaping. Studio reads the same text the same way
 * wherever it shows a message the Marketplace did not convert: the brief-stage chat, a message
 * still sending, and older messages stored before the Marketplace did it.
 */

/** The only link schemes a message may carry; everything else (`javascript:`, `data:`, `tel:`) stays text. */
export const SAFE_LINK_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:", "mailto:"]);

/** Every link in the chat opens outside it and passes no opener or referrer. */
export const SAFE_LINK_TARGET = "_blank";
export const SAFE_LINK_REL = "noopener noreferrer nofollow";

export type LinkedTextToken = { kind: "text"; text: string } | { kind: "link"; label: string; href: string };

/** The href Studio will render for `raw`, or null when it is not an `http`, `https` or `mailto` address. */
export function safeLinkHref(raw: string): string | null {
  const value = raw.trim();
  // A relative or scheme-less address would resolve against Studio itself; only absolute ones count.
  if (!/^(https?:\/\/|mailto:)/i.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!SAFE_LINK_PROTOCOLS.has(url.protocol)) return null;
  if (url.protocol === "mailto:" ? url.pathname === "" : url.hostname === "") return null;
  return url.href;
}

/**
 * The href for an address someone typed into the link field: `example.com/brief` reads as
 * `https://`, `bob@acme.com` as `mailto:`, any other scheme is judged as written, so `javascript:`
 * is refused rather than prefixed.
 */
export function linkHrefFromInput(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  // A bare email is an email link, not `https://name@host` (a login name on a web address).
  if (/^[^\s@/:]+@[^\s@/:]+\.[^\s@/:]+$/.test(value)) return safeLinkHref(`mailto:${value}`);
  // `acme.com:8080/x` and `localhost:3000` carry a port, not a scheme; `mailto:24support@…` is a scheme.
  const port = /^[^\s:/]+:\d+(?:[/?#]|$)/.test(value);
  return safeLinkHref(!port && /^[a-z][a-z\d+.-]*:/i.test(value) ? value : `https://${value}`);
}

/**
 * What the link button writes: `[label](url)`, or the bare address when there is no distinct label
 * and it reads back as the same link (an address ending in `.` or holding `'` would not, so it
 * keeps the bracket form). The result always reads back as exactly one link to `href`.
 */
export function linkMarkdown(label: string, href: string): string {
  const text = label.replace(/[[\]]/g, "").replace(/\s+/g, " ").trim();
  if (!text || text === href) {
    const bare = linkedTextTokens(href);
    if (bare.length === 1 && bare[0]?.kind === "link" && bare[0].href === href) return href;
  }
  const encoded = href.replace(
    /[()\s]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
  // A label cannot hold brackets, so an address shown as its own label spells them encoded.
  return `[${text || href.replaceAll("[", "%5B").replaceAll("]", "%5D")}](${encoded})`;
}

// `[label](url)` first, then a bare http(s) or mailto address up to the next whitespace or quote.
// The label stops at the next `[`; the markdown address takes balanced `(…)` and the bare address
// balanced `[…]` (`?f[a]=1`, `[::1]`), each one level deep. Every alternative starts on a distinct
// character, so the scan stays linear on hostile input, and a bare address ends at a `]` it never
// opened (`[see https://a.com](…)`) or at a `[…](` that starts the next markdown link, without
// swallowing the link after it.
const LINK_PATTERN =
  /\[([^[\]\n]+)\]\(((?:https?:\/\/|mailto:)(?:[^\s()]|\([^\s()]*\))+)\)|((?:https?:\/\/|mailto:)(?:[^\s<>"'`[\]]|\[[^\s<>"'`[\]]*\](?!\())+)/gi;

/**
 * Punctuation that ends a sentence rather than the address it follows (`see https://x.com.`), and
 * a `)` that closes a parenthesis opened before the address. Counts once, then walks back: linear.
 */
function trimBareAddress(candidate: string): string {
  const opens = countOf(candidate, "(");
  let closes = countOf(candidate, ")");
  let end = candidate.length;
  while (end > 0) {
    const char = candidate[end - 1] as string;
    if (/[.,;:!?]/.test(char)) end -= 1;
    else if (char === ")" && opens < closes) {
      end -= 1;
      closes -= 1;
    } else break;
  }
  return candidate.slice(0, end);
}

function countOf(text: string, char: string): number {
  let count = 0;
  for (const each of text) if (each === char) count += 1;
  return count;
}

/** A safe link and where its source text sits in the plain text it was read from. */
export type LinkedTextSpan = { start: number; end: number; label: string; href: string };

/** Every safe link in plain text with its source range, by the same rules `linkedTextTokens` reads. */
export function linkedTextSpans(text: string): LinkedTextSpan[] {
  const spans: LinkedTextSpan[] = [];
  for (const match of text.matchAll(LINK_PATTERN)) {
    const start = match.index;
    const [whole, label, labelled, bare] = match;
    if (labelled !== undefined && label !== undefined) {
      const href = safeLinkHref(labelled);
      if (href && label.trim()) spans.push({ start, end: start + whole.length, label: label.trim(), href });
      continue;
    }
    if (bare === undefined) continue;
    const address = trimBareAddress(bare);
    const href = safeLinkHref(address);
    if (href) spans.push({ start, end: start + address.length, label: address, href });
  }
  return spans;
}

/** Splits plain text into text runs and safe links; an unsafe or malformed address stays text. */
export function linkedTextTokens(text: string): LinkedTextToken[] {
  const tokens: LinkedTextToken[] = [];
  let cursor = 0;
  for (const span of linkedTextSpans(text)) {
    if (span.start > cursor) tokens.push({ kind: "text", text: text.slice(cursor, span.start) });
    tokens.push({ kind: "link", label: span.label, href: span.href });
    cursor = span.end;
  }
  if (cursor < text.length) tokens.push({ kind: "text", text: text.slice(cursor) });
  return tokens;
}
