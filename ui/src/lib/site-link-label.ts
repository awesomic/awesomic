/**
 * Sonner's 356px toast cannot hold `https://` plus a studio subdomain plus the action
 * button on one line, and a URL broken mid-domain reads as corrupted. The scheme is the
 * half a reader never needs, so it is dropped from the label and kept in `href`.
 *
 * Label only: every caller keeps the untouched URL for `href` and the clipboard, so a
 * trailing slash trimmed here never changes where the link goes.
 */
export function siteLinkLabel(url: string): string {
  return url.replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

/**
 * The publish dialog publishes one page, but the site's published URL is its root, so a
 * toast built from it sends `/link-in-bio` users to the homepage and they conclude the
 * wrong version went live. Setting `pathname` (instead of resolving the path as a
 * relative URL) keeps the site's host even for a path shaped like `//other.host`.
 *
 * The page path is path-space (stored decoded) and the public site decodes the request
 * path exactly once, so this is the one place it becomes URL-space: each segment is
 * encoded here, because the `pathname` setter alone leaves a literal `%` unencoded.
 */
export function sitePageUrl(siteUrl: string, pagePath: string): string {
  const url = new URL(siteUrl);
  url.pathname = pagePath.split("/").map(encodeURIComponent).join("/");
  return url.href;
}
