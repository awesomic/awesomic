// Not in the open-source edition. Private source: same path.
// The billing handlers are hidden; core keeps only this open-redirect guard (used by return URLs).

/** True only when `url` parses, is http(s), and its origin is in `allowedOrigins`. */
export function isAllowedOrigin(url: string, allowedOrigins: ReadonlySet<string>): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    return allowedOrigins.has(parsed.origin);
  } catch {
    return false;
  }
}
