/**
 * Closed sandbox policy for framing arbitrary external sites. Never widen
 * without a security review: no allow-same-origin (frame could read Studio
 * state), no allow-popups (native-looking windows in the desktop shell), no
 * allow-forms.
 */
export const LINK_TAB_IFRAME_SANDBOX = "allow-scripts";

export function admitExternalLinkUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) return null;
    if (url.username !== "" || url.password !== "") return null;
    return url.href;
  } catch {
    return null;
  }
}

export function linkTabPath(url: string): string {
  return `/link?url=${encodeURIComponent(url)}`;
}

export function linkUrlFromSearch(search: URLSearchParams): string | null {
  const raw = search.get("url");
  return raw ? admitExternalLinkUrl(raw) : null;
}
