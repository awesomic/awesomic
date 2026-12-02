/**
 * Links and bodies of the account emails Studio sends: the shared origin and set-password link
 * builders, the "Verify your access" email of a security claim, the invite email of a teammate added
 * from Settings → Team, and the Facebook email confirmation.
 *
 * Every account email (these three, `buildVerificationEmail`, `buildPasswordResetEmail`) renders in the shared
 * frame (`email/email-layout.ts`) and goes out from the admin's account sender (`sender: "account"`).
 */

import { buildFramedEmail, type EmailBody, emailLogoUrl } from "@/email/email-layout.ts";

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

/** The email logo on the configured app origin only, like every account link (`configuredAppOrigin`). */
export function appEmailLogoUrl(): string | null {
  return emailLogoUrl(configuredAppOrigin());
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

/**
 * The security email of a claim. Its wording matches the `/verify-access` page and the
 * set-password form, so the customer reads one story wherever they land.
 */
export function buildVerifyAccessEmail(name: string | null, verifyUrl: string, expiresInHours: number): EmailBody {
  const greeting = name?.trim() ? `Hi ${name.trim()},` : "Hi,";
  return {
    ...buildFramedEmail({
      subject: "Verify your access to Awesomic",
      logoUrl: appEmailLogoUrl(),
      intro: [
        greeting,
        "Your Awesomic account is now connected to your company's Awesomic work.",
        {
          bold: "For your security, we need to confirm it's you before you continue.",
          text: "We signed you out of Awesomic on every device until you do.",
        },
        "Set a new password to finish verifying your access:",
      ],
      button: { label: "Set a new password", url: verifyUrl },
      outro: [
        `This link expires in ${expiresInHours} hours. If it has expired, sign in with your email and we will send you a new one.`,
        "If you didn't expect this email, you can ignore it.",
      ],
    }),
    sender: "account",
  };
}

/** The mailbox proof for a Facebook profile whose Graph email is not itself verified. */
export function buildFacebookEmailConfirmationEmail(confirmUrl: string): EmailBody {
  return {
    ...buildFramedEmail({
      subject: "Confirm your email to sign in with Facebook",
      logoUrl: appEmailLogoUrl(),
      intro: ["Confirm your email to finish signing in to Awesomic with Facebook."],
      button: { label: "Confirm your email", url: confirmUrl },
      outro: [
        "This link works for 30 minutes in the browser where you started signing in.",
        "If you didn't try to sign in to Awesomic with Facebook, ignore this email.",
      ],
    }),
    sender: "account",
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
  return {
    ...buildFramedEmail({
      subject,
      logoUrl: appEmailLogoUrl(),
      intro: [`${subject}.`, "Set your password to sign in:"],
      button: { label: "Set your password", url: urls.setPasswordUrl },
      outro: ["This link expires in 1 hour. If it has expired, get a new one:", { link: urls.renewUrl }],
    }),
    sender: "account",
  };
}
