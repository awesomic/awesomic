/**
 * Pure URL helpers for the Reference preview mold + link paste flow
 * (FINAL-PLAN §4.2.3). Extracted so they stay unit-testable in a
 * DOM-free bun runtime.
 */

/** Extract the hostname without `www.` prefix. Returns the raw input on parse failure. */
export function extractDomain(url: string): string {
  try {
    const { hostname } = new URL(url);
    return hostname.replace(/^www\./i, "");
  } catch {
    return url;
  }
}

/** Return a best-guess favicon URL for a given page URL, or null on parse failure. */
export function guessFaviconUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}/favicon.ico`;
  } catch {
    return null;
  }
}

/** True when `text` parses as a valid HTTP(S) URL with a non-empty hostname. */
export function looksLikeHttpUrl(text: string): boolean {
  try {
    const parsed = new URL(text.trim());
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

const NON_PUBLIC_HOST_SUFFIXES = [
  ".local",
  ".localhost",
  ".internal",
  ".intranet",
  ".lan",
  ".home",
  ".corp",
  ".test",
  ".example",
  ".invalid",
  ".onion",
];

/**
 * Restrict domains passed to the favicon resolver. IP literals, `localhost`,
 * single-label intranet names, reserved/private suffixes and explicit ports
 * are refused. DNS can still resolve public-looking names to private addresses,
 * so the reader's browser must never fetch these hosts directly.
 */
export function isPublicFaviconHost(parsed: URL): boolean {
  if (parsed.protocol !== "https:" || parsed.port !== "" || parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".") || host.startsWith("[") || host.includes(":")) return false;
  if (/^[0-9.]+$/.test(host)) return false;
  if (!host.includes(".")) return false;
  return !NON_PUBLIC_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** Fetch arbitrary-host favicons through the existing Google S2 resolver, not the reader's local network. */
export function secureFaviconUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (!isPublicFaviconHost(parsed)) return null;
  return `https://www.google.com/s2/favicons?domain_url=${encodeURIComponent(parsed.origin)}&sz=64`;
}

export type BareUrlSegment = { kind: "text"; text: string } | { kind: "url"; text: string };

// A backtick ends the URL, so a URL quoted in a code span is linked without it.
const BARE_HTTP_URL_PATTERN = /https?:\/\/[^\s<>"'`\]]+/g;
const TRAILING_URL_PUNCTUATION = /[.,!?;:]+$/;

function trimBareUrl(candidate: string): string {
  let url = candidate;
  while (url.length > 0) {
    const punctuation = TRAILING_URL_PUNCTUATION.exec(url)?.[0];
    if (punctuation) {
      url = url.slice(0, -punctuation.length);
      continue;
    }
    if (!url.endsWith(")")) break;
    const opens = (url.match(/\(/g) ?? []).length;
    const closes = (url.match(/\)/g) ?? []).length;
    if (closes <= opens) break;
    url = url.slice(0, -1);
  }
  return url;
}

/** Split plain text into text and bare http(s) URL segments, leaving trailing punctuation as text. */
export function splitBareHttpUrls(text: string): BareUrlSegment[] {
  const segments: BareUrlSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(BARE_HTTP_URL_PATTERN)) {
    const start = match.index ?? 0;
    const url = trimBareUrl(match[0]);
    if (!looksLikeHttpUrl(url)) continue;
    if (start > cursor) segments.push({ kind: "text", text: text.slice(cursor, start) });
    segments.push({ kind: "url", text: url });
    cursor = start + url.length;
  }
  if (cursor < text.length) segments.push({ kind: "text", text: text.slice(cursor) });
  return segments;
}
