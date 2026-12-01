import { buildPasswordResetUrl, escapeHtml } from "@/auth/auth-email.ts";
import { generateToken } from "@/auth/helpers.ts";
import { isLocalDevAuthShortcutsEnabled } from "@/auth/local-dev-auth-shortcuts.ts";
import type { PgPool } from "@/db/pool.ts";
import type { EmailSender } from "@/email/email-sender.ts";
import { WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("auth");

/** One reset email per account per interval: the per-IP limit alone let anyone mail a stranger repeatedly. */
export const PASSWORD_RESET_RESEND_INTERVAL_SECONDS = 60;

/** The error code a password sign-in answers when it emailed a migrated account its set-password link. */
export const STUDIO_PASSWORD_LINK_SENT = "STUDIO_PASSWORD_LINK_SENT";

/**
 * A Marketplace-migrated account has no Studio password, so its password sign-in can never succeed. Instead of a
 * dead-end "Invalid credentials", the sign-in emails its owner the set-password link and says so. A local checkout
 * without an email service carries the link in the body, as the reset request does.
 */
export class StudioPasswordLinkSentError extends WorkerError {
  constructor(private readonly resetUrl: string | null) {
    super(
      "For your security, we sent a link to your email to confirm your access and set your Supernova password. Use the link in the newest email.",
      STUDIO_PASSWORD_LINK_SENT,
      403,
    );
    this.name = "StudioPasswordLinkSentError";
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), ...(this.resetUrl ? { reset_url: this.resetUrl } : {}) };
  }
}

export function buildPasswordResetEmail(resetUrl: string): { subject: string; html: string; text: string } {
  const safeResetUrl = escapeHtml(resetUrl);
  return {
    subject: "Reset your Awesomic password",
    html: [
      "<p>Use this link to reset your Awesomic password:</p>",
      `<p><a href="${safeResetUrl}">Reset password</a></p>`,
      "<p>This link expires in 1 hour. If you did not request a reset, you can ignore this email.</p>",
    ].join(""),
    text: [
      "Use this link to reset your Awesomic password:",
      resetUrl,
      "",
      "This link expires in 1 hour. If you did not request a reset, you can ignore this email.",
    ].join("\n"),
  };
}

/**
 * Mints and emails a password reset link for a verified, enabled account, at most once per
 * `PASSWORD_RESET_RESEND_INTERVAL_SECONDS`: inside the interval nothing is sent and the earlier link stays valid.
 * Returns the link only on a local checkout with the dev shortcuts on (null otherwise, and when nothing was minted).
 * A send that fails is a 502 and withdraws its link, so inside the interval a link is always one that went out, and
 * no caller tells the person an email went out when it did not.
 */
export async function issuePasswordResetLink(
  pool: Pick<PgPool, "query">,
  req: Request,
  user: { id: string; email: string },
  emailSender: EmailSender | null,
): Promise<string | null> {
  const token = generateToken();
  const result = await pool.query<{ id: string }>(
    `UPDATE users
     SET verification_token = $2, verification_token_created_at = NOW()
     WHERE id = $1 AND email_verified = true AND disabled = FALSE
       AND (verification_token_created_at IS NULL
         OR verification_token_created_at <= NOW() - ($3 * INTERVAL '1 second'))
     RETURNING id`,
    [user.id, token, PASSWORD_RESET_RESEND_INTERVAL_SECONDS],
  );
  if ((result.rowCount ?? 0) === 0) return null;

  const resetUrl = buildPasswordResetUrl(req, token);
  if (emailSender) {
    try {
      await emailSender.send({ to: user.email, ...buildPasswordResetEmail(resetUrl) });
      log.info("Password reset email sent", { user_id: user.id });
    } catch (err) {
      log.error("Failed to send password reset email", { user_id: user.id, error: String(err) });
      // Withdraw the link nobody received and free the interval, so the next attempt sends a real one and no
      // caller (the sign-in's "we sent a link") can mistake the throttle for a delivered email.
      await pool.query(
        `UPDATE users SET verification_token = NULL, verification_token_created_at = NULL
         WHERE id = $1 AND verification_token = $2`,
        [user.id, token],
      );
      throw new WorkerError("Unable to send password reset email", "EMAIL_DELIVERY_FAILED", 502);
    }
  }
  // A local checkout without an email service shows the link on the sign-in page instead.
  return isLocalDevAuthShortcutsEnabled() ? resetUrl : null;
}
