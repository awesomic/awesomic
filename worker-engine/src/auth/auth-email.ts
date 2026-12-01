/**
 * Links and bodies of the account emails Studio sends: the shared origin and set-password link
 * builders, HTML escaping, the "Verify your access" email of a security claim, and the invite email of
 * a teammate added from Settings → Team.
 *
 * Every builder returns `{ subject, html, text }` in the same plain Awesomic template the other
 * auth emails use (`buildVerificationEmail`, `buildPasswordResetEmail` in `auth/password-reset-link.ts`).
 */

const PASSWORD_RESET_TOKEN_PARAM = "reset_token";
const PASSWORD_RESET_TOKEN_PLACEHOLDER = "{token}";

/**
 * The query flag that opens the set-password form with security framing instead of the plain
 * reset copy. The UI reads the same literal (`ui/src/lib/verify-access.ts`).
 */
export const VERIFY_ACCESS_LINK_PURPOSE = "verify_access";

/**
 * The query flag that opens the set-password form as a first password for an invited teammate.
 * The UI reads the same literal (`ui/src/lib/teammate-invite.ts`).
 */
const TEAMMATE_INVITE_LINK_PURPOSE = "invite";

export interface EmailBody {
  subject: string;
  html: string;
  text: string;
}

export function buildAppOrigin(req: Request): string {
  const url = new URL(req.url);
  return process.env.PUBLIC_APP_URL?.trim().replace(/\/$/, "") || url.origin;
}

export function buildPasswordResetUrl(req: Request, token: string): string {
  return passwordResetUrlOn(buildAppOrigin(req), token);
}

/** The reset link on `origin`, honouring an operator-configured `PASSWORD_RESET_URL`. */
function passwordResetUrlOn(origin: string, token: string): string {
  const configuredResetUrl = process.env.PASSWORD_RESET_URL?.trim();
  const resetUrl = configuredResetUrl || `${origin}/login`;
  if (resetUrl.includes(PASSWORD_RESET_TOKEN_PLACEHOLDER)) {
    return new URL(resetUrl.replaceAll(PASSWORD_RESET_TOKEN_PLACEHOLDER, encodeURIComponent(token)), origin).toString();
  }

  const url = new URL(resetUrl, origin);
  url.searchParams.set(PASSWORD_RESET_TOKEN_PARAM, token);
  return url.toString();
}

/**
 * The app origin an operator configured (`PUBLIC_APP_URL`), or null. Never the request's own origin:
 * a security link built from a request would follow a forged `Host` header and mail the account's
 * token to whoever sent it.
 */
export function configuredAppOrigin(): string | null {
  const raw = process.env.PUBLIC_APP_URL?.trim();
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/**
 * The set-password link of a security claim: the ordinary reset link, flagged for its framing, on
 * the configured app origin only. Null when no origin is configured, so no claim link is ever sent
 * where an attacker could have chosen the host.
 */
export function buildVerifyAccessUrl(token: string): string | null {
  const origin = configuredAppOrigin();
  if (!origin) return null;
  const url = new URL(passwordResetUrlOn(origin, token));
  url.searchParams.set("purpose", VERIFY_ACCESS_LINK_PURPOSE);
  return url.toString();
}

interface TeammateInviteUrls {
  /** The ordinary reset link (one hour), flagged so the form reads as a first password. */
  setPasswordUrl: string;
  /** The sign-in page's "forgot password" form, which mails a fresh link once the first one expired. */
  renewUrl: string;
}

/** An invite's links, on the configured app origin only (see `configuredAppOrigin`); null without one. */
export function buildTeammateInviteUrls(token: string): TeammateInviteUrls | null {
  const origin = configuredAppOrigin();
  if (!origin) return null;
  const setPasswordUrl = new URL(passwordResetUrlOn(origin, token));
  setPasswordUrl.searchParams.set("purpose", TEAMMATE_INVITE_LINK_PURPOSE);
  const renewUrl = new URL("/login", origin);
  renewUrl.searchParams.set("mode", "forgot");
  return { setPasswordUrl: setPasswordUrl.toString(), renewUrl: renewUrl.toString() };
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });
}

/**
 * The security email of a claim. Its wording matches the `/verify-access` page and the
 * set-password form, so the customer reads one story wherever they land.
 */
export function buildVerifyAccessEmail(name: string | null, verifyUrl: string, expiresInHours: number): EmailBody {
  const greeting = name?.trim() ? `Hi ${name.trim()},` : "Hi,";
  const intro = "Your Awesomic account is now connected to your company's Awesomic work.";
  const security = "For your security, we need to confirm it's you before you continue.";
  const signedOut = "We signed you out of Awesomic on every device until you do.";
  const action = "Set a new password to finish verifying your access:";
  const expiry = `This link expires in ${expiresInHours} hours. If it has expired, sign in with your email and we will send you a new one.`;
  const ignore = "If you didn't expect this email, you can ignore it.";
  return {
    subject: "Verify your access to Awesomic",
    html: [
      `<p>${escapeHtml(greeting)}</p>`,
      `<p>${escapeHtml(intro)}</p>`,
      `<p><strong>${escapeHtml(security)}</strong> ${escapeHtml(signedOut)}</p>`,
      `<p>${escapeHtml(action)}</p>`,
      `<p><a href="${escapeHtml(verifyUrl)}">Set a new password</a></p>`,
      `<p>${escapeHtml(expiry)}</p>`,
      `<p>${escapeHtml(ignore)}</p>`,
    ].join(""),
    text: [greeting, "", intro, "", `${security} ${signedOut}`, "", action, verifyUrl, "", expiry, "", ignore].join(
      "\n",
    ),
  };
}

/** The mailbox proof for a Facebook profile whose Graph email is not itself verified. */
export function buildFacebookEmailConfirmationEmail(confirmUrl: string): EmailBody {
  const intro = "Confirm your email to finish signing in to Awesomic with Facebook.";
  const expiry = "This link works for 30 minutes in the browser where you started signing in.";
  const ignore = "If you didn't try to sign in to Awesomic with Facebook, ignore this email.";
  return {
    subject: "Confirm your email to sign in with Facebook",
    html: [
      `<p>${escapeHtml(intro)}</p>`,
      `<p><a href="${escapeHtml(confirmUrl)}">Confirm your email</a></p>`,
      `<p>${escapeHtml(expiry)}</p>`,
      `<p>${escapeHtml(ignore)}</p>`,
    ].join(""),
    text: [intro, confirmUrl, "", expiry, "", ignore].join("\n"),
  };
}

interface TeammateInvite {
  /** The company owner who sent it; null or blank when Studio has no name for them. */
  inviterName: string | null;
  companyName: string;
  urls: TeammateInviteUrls;
}

/** The email of a teammate the company owner added from Settings → Team. */
export function buildTeammateInviteEmail({ inviterName, companyName, urls }: TeammateInvite): EmailBody {
  const inviter = inviterName?.trim();
  const subject = inviter
    ? `${inviter} added you to ${companyName} on Awesomic`
    : `You were added to ${companyName} on Awesomic`;
  const added = `${subject}.`;
  const expiry = "This link expires in 1 hour. If it has expired, get a new one:";
  return {
    subject,
    html: [
      `<p>${escapeHtml(added)}</p>`,
      `<p><a href="${escapeHtml(urls.setPasswordUrl)}">Set your password</a> to sign in.</p>`,
      `<p>${escapeHtml(expiry)} <a href="${escapeHtml(urls.renewUrl)}">${escapeHtml(urls.renewUrl)}</a></p>`,
    ].join(""),
    text: [added, "", "Set your password to sign in:", urls.setPasswordUrl, "", expiry, urls.renewUrl].join("\n"),
  };
}
