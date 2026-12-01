/**
 * True when `value` is a path that can only navigate within this origin.
 *
 * Two shapes defeat a naive `startsWith("/")` check and both send the browser
 * somewhere else: `//evil.example` is protocol-relative, and `/\evil.example`
 * is normalized to `//evil.example` by the URL parser before resolving. Absolute
 * URLs and `../` traversal fail the leading-slash test on their own.
 *
 * This is defense-in-depth for navigation the frontend builds. It is NOT the
 * enforcement point for a `return_to` handed to the Marketplace broker: that one
 * is re-validated after percent-decoding by the backend `/start` route
 * (`normalizeReturnTo` in worker-engine/src/auth/oauth/oauth-core.ts), so an
 * encoded `/%2F%2Fevil` that slips past this raw-string check is still refused
 * server-side.
 */
export function isSameOriginPath(value: string): boolean {
  return value.startsWith("/") && value[1] !== "/" && value[1] !== "\\";
}
