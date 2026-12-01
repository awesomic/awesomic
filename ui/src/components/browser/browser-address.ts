/**
 * What a person typed into an address field or the launcher, read the way a
 * browser's omnibox reads it: something that looks like an address opens it,
 * anything else searches the web.
 */

export const WEB_SEARCH_URL = "https://www.google.com/search?q=";

/** The blank page a new tab starts on. */
export const NEW_TAB_URL = "about:blank";

export type AddressInput = { kind: "url"; url: string; host: string } | { kind: "search"; url: string; query: string };

// `example.com`, `sub.example.co.uk/path`, `localhost:3000`, `10.0.0.1:8080/x`.
const HOST_LIKE = /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,63})(?::\d{1,5})?(?:[/?#]|$)/iu;
// The whole host must be local: `10.com` or `localhost.evil.com` are public names and stay https.
const LOCAL_HOST = /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3})(?=[:/?#]|$)/i;

function toUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

/** Reads typed text as an address to open or a web search; null for blank text. */
export function resolveAddressInput(text: string): AddressInput | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (/\s/.test(trimmed)) return search(trimmed);
  if (/^https?:\/\//i.test(trimmed)) {
    const url = toUrl(trimmed);
    return url ? { kind: "url", url: url.href, host: url.host } : search(trimmed);
  }
  if (HOST_LIKE.test(trimmed)) {
    // Local addresses rarely have certificates; everything else is https first.
    const scheme = LOCAL_HOST.test(trimmed) ? "http://" : "https://";
    const url = toUrl(`${scheme}${trimmed}`);
    if (url) return { kind: "url", url: url.href, host: url.host };
  }
  return search(trimmed);
}

function search(query: string): AddressInput {
  return { kind: "search", url: `${WEB_SEARCH_URL}${encodeURIComponent(query)}`, query };
}

/** The host a page lives on (`github.com`), without `www.`; empty for a blank page. */
export function displayHost(url: string): string {
  if (!url || url === NEW_TAB_URL) return "";
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/** The exact host (and port) of an address, as the browser host matches it; empty when it is not a URL. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** A plain-http page: the address field says "Not secure". */
export function isInsecureUrl(url: string): boolean {
  return /^http:\/\//i.test(url);
}

export function isNewTabUrl(url: string): boolean {
  return !url || url === NEW_TAB_URL;
}

/** The address as the field shows it while focused: the full URL, blank for a new tab. */
export function editableAddress(url: string): string {
  return isNewTabUrl(url) ? "" : url;
}
