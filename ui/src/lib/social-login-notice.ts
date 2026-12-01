import { marketplaceSignInNotice } from "./marketplace-sign-in-notice";
import { MARKETPLACE_LOGIN_PROVIDER, SOCIAL_PROVIDERS } from "./social-login-start";

/**
 * The `<provider>=<status>` outcomes the social start route (the direct provider when configured,
 * else the Marketplace broker) redirects the login page back with. `failed` carries a `reason` code; the other two are
 * self-describing policy outcomes with no reason. This module is the single
 * place that turns those flags into a user-safe sentence — the raw `reason` code
 * is NEVER shown.
 */
type SocialLoginStatus = "failed" | "link_password_required" | "email_unverified" | "check_email";

const STATUSES = new Set<SocialLoginStatus>(["failed", "link_password_required", "email_unverified", "check_email"]);
// The button providers plus the button-less Marketplace session login, whose
// refusals land here with the same copy.
const PROVIDER_IDS = new Set<string>([...SOCIAL_PROVIDERS.map((provider) => provider.id), MARKETPLACE_LOGIN_PROVIDER]);

const GENERIC_MESSAGE = "We couldn't sign you in. Please try again.";

export interface SocialLoginNotice {
  /** The provider id from the query key, e.g. `"google"`. */
  providerId: string;
  /** Ready-to-render, user-safe sentence. Never contains a raw reason code. */
  message: string;
  informational: boolean;
}

function isStatus(value: string): value is SocialLoginStatus {
  return STATUSES.has(value as SocialLoginStatus);
}

/**
 * Copy for the outcomes that earn their own sentence: the `link_password_required`
 * and `email_unverified` policy flags, and the `failed` reasons `cancelled`, `no_email`,
 * and `account_not_linked` (only from an adapter without a self-heal: the Marketplace sign-in heals
 * a sign-in the visitor asked for, and a silent one never shows a notice).
 * Every other `failed` reason — and every unknown or forged one — falls through
 * to the generic message, so the raw reason code is never rendered. `reason` is
 * only ever compared by strict equality (never used to index an object), so a
 * crafted `?reason=toString`/`constructor` can't select a prototype member.
 */
function messageFor(status: SocialLoginStatus, reason: string | null): string {
  const marketplaceNotice = marketplaceSignInNotice(status, reason);
  if (marketplaceNotice) return marketplaceNotice;
  if (status === "link_password_required") {
    return "An account already exists for this email. Sign in with your password first, then link your social account.";
  }
  if (status === "email_unverified") {
    return "Your email address isn't verified yet. Verify it with your provider, then try again.";
  }
  if (status === "check_email") {
    return "We sent you an email. Open the link in it on this device to finish signing in with Facebook.";
  }
  // status === "failed"
  if (reason === "cancelled") {
    return "You cancelled the sign-in. Try again whenever you're ready.";
  }
  if (reason === "no_email") {
    return "Your account didn't share an email address, so we couldn't sign you in this way.";
  }
  return GENERIC_MESSAGE;
}

/** User-safe copy for a failed in-app social sign-in. */
export function socialLoginFailureMessage(reason: string | null): string {
  if (reason === "check_email") {
    return "We sent you an email. Open the link on this phone, then tap Continue with Facebook again.";
  }
  if (reason === "link_password_required" || reason === "email_unverified") return messageFor(reason, null);
  if (reason === "email_not_linked") return messageFor("link_password_required", reason);
  return messageFor("failed", reason);
}

/**
 * Read a single social-login notice out of the login page's query string, or
 * `null` when there is none. Scans for the first param whose KEY names a known
 * social provider AND whose value is a recognized status
 * (`<provider>=failed|link_password_required|email_unverified`).
 *
 * Matching on the KEY — not just a status-shaped value — is deliberate: an
 * unrelated login param such as `?prompt=failed` (the landing flow forwards the
 * user's task text as `?prompt=`) must not be misread as a provider error. A
 * broker redirect only ever names a provider from the static set, so that set is
 * the right allow-list.
 */
export function readSocialLoginNotice(params: URLSearchParams): SocialLoginNotice | null {
  for (const [key, value] of params.entries()) {
    if (!isStatus(value)) continue;
    if (!PROVIDER_IDS.has(key)) continue;
    return {
      providerId: key,
      message: messageFor(value, params.get("reason")),
      informational: value === "check_email",
    };
  }
  return null;
}
