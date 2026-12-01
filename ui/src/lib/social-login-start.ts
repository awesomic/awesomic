import { buildPostLoginDestination } from "./new-task-draft";
import { isSameOriginPath } from "./same-origin-path";

/**
 * The social login providers Studio offers, in display order. A STATIC closed
 * set that mirrors the button providers of the Marketplace broker's
 * `MARKETPLACE_SOCIAL_PROVIDERS` (worker-engine/src/api/routes/marketplace-oauth.ts).
 * There is no runtime "enabled providers" signal for the buttons — they ship
 * with the backend that serves their `/start` route. Display names carry the correct brand casing
 * ("LinkedIn"), which a naive capitalize of the id would get wrong. The broker's
 * fourth provider, {@link MARKETPLACE_LOGIN_PROVIDER}, has no button.
 */
export const SOCIAL_PROVIDERS = [
  { id: "google", displayName: "Google" },
  { id: "facebook", displayName: "Facebook" },
  { id: "linkedin", displayName: "LinkedIn" },
] as const;

export type SocialProviderId = (typeof SOCIAL_PROVIDERS)[number]["id"];

/**
 * The broker provider for the customer's own Marketplace session
 * (worker-engine/src/api/routes/marketplace-oauth.ts). No button: only the silent
 * sign-in in `marketplace-silent-sign-in.ts` starts it.
 */
export const MARKETPLACE_LOGIN_PROVIDER = "marketplace";

/**
/**
 * The shared same-origin rule plus the stricter checks a sign-in round trip needs:
 * no control characters or spaces, no protocol-relative shape after percent-decoding,
 * and an OAuth consent return only in its exact `/oauth/authorize[?…]` form. Still
 * defense-in-depth: the backend `normalizeReturnTo` remains the enforcement point.
 */
function isSafeSocialReturnTo(value: string): boolean {
  if (!isSameOriginPath(value)) return false;
  if (value.startsWith("/oauth/authorize") && value !== "/oauth/authorize" && !value.startsWith("/oauth/authorize?"))
    return false;
  if ([...value].some((char) => (char.codePointAt(0) ?? 0) <= 0x20)) return false;
  const path = value.split("?", 1)[0] ?? value;
  try {
    return isSameOriginPath(decodeURIComponent(path));
  } catch {
    return true;
  }
}

/**
 * Browser navigation target that kicks off `provider`'s sign-in through the social start route
 * (the direct provider when configured, else the Marketplace broker) and lands the user back at
 * `returnTo` afterwards. This is a TOP-LEVEL navigation — never fetch
 * it. The frontend does NOT mint state; the `/start` route does.
 *
 * `provider` is a path segment and `return_to` is the only query param, both
 * percent-encoded. An unsafe `returnTo` falls back to the standard post-login
 * destination (`buildPostLoginDestination`) instead of being emitted as-is, so
 * the returned URL is always same-origin. The base same-origin rule is owned by
 * `isSameOriginPath`; the authoritative check is still the backend `normalizeReturnTo`.
 */
export function buildSocialStartUrl(provider: string, returnTo: string): string {
  const safeReturnTo = isSafeSocialReturnTo(returnTo) ? returnTo : buildPostLoginDestination(null);
  return `/api/auth/social/${encodeURIComponent(provider)}/start?return_to=${encodeURIComponent(safeReturnTo)}`;
}

/** Native app navigation target for the direct provider route. */
export function buildDirectSocialStartUrl(provider: SocialProviderId, returnTo: string): string {
  const safeReturnTo = isSafeSocialReturnTo(returnTo) ? returnTo : buildPostLoginDestination(null);
  return `/api/auth/${encodeURIComponent(provider)}/start?return_to=${encodeURIComponent(safeReturnTo)}`;
}
