/**
 * "Verify your access" — the public half of a security claim (`auth/access-claim.ts`).
 *
 * POST /auth/verify-access/status — whether an email must verify its access before signing in, and
 *   whether a working set-password link is out to it (so the page never says "we sent a link" when
 *   the email failed)
 * POST /auth/verify-access/resend — send the claimed account a fresh set-password link
 *
 * Both are public: a claimed account has no session. Neither tells an unknown email from a known
 * one. `status` answers `true` only for an account with a pending claim, which the password login
 * already reveals to whoever types that email (it routes to this page); `link_sent` adds only
 * whether that claim's link went out. `resend` answers the same message whatever happened, and the
 * page reads `status` again to tell the owner whether the new link really left. A resend reaches only the account's own mailbox, at most once a
 * minute per account (a conditional UPDATE in the database) on top of the per-IP limit every public
 * POST passes (`pre-auth-mutation-rate-limit.ts`).
 */
import {
  ACCESS_CLAIM_LINK_TTL_HOURS,
  accessClaimStateForEmail,
  reissueAccessClaimToken,
  withdrawUndeliveredClaimLink,
} from "@/auth/access-claim.ts";
import { buildVerifyAccessEmail, buildVerifyAccessUrl, configuredAppOrigin } from "@/auth/auth-email.ts";
import { isValidEmail } from "@/auth/helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import { createEmailSenderFromEnv, type EmailSender } from "@/email/email-sender.ts";
import { ValidationError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { jsonResponse, readJsonBody } from "../utils.ts";

const log = createLogger("verify-access");

/** The one answer `resend` gives, so it never says whether the email has an account. */
export const VERIFY_ACCESS_RESEND_MESSAGE =
  "If this email needs to verify its access, we sent a new link. Check your inbox and spam folder.";

export interface VerifyAccessDeps {
  emailSender?: () => EmailSender | null;
}

async function readEmail(req: Request): Promise<string> {
  const body = await readJsonBody(req);
  const email = (typeof body.email === "string" ? body.email : "").trim().toLowerCase();
  if (!isValidEmail(email)) throw new ValidationError("Invalid email format", { email: "must be a valid email" });
  return email;
}

export function createVerifyAccessHandlers(pool: PgPool, deps: VerifyAccessDeps = {}) {
  const emailSender = deps.emailSender ?? createEmailSenderFromEnv;

  async function handleVerifyAccessStatus(req: Request): Promise<Response> {
    const email = await readEmail(req);
    const state = await accessClaimStateForEmail(pool, email);
    return jsonResponse({ verify_access: state.pending, link_sent: state.linkSent });
  }

  async function handleVerifyAccessResend(req: Request): Promise<Response> {
    const email = await readEmail(req);
    const sender = emailSender();
    if (!sender || !configuredAppOrigin()) {
      // Nothing could reach the mailbox, or no trusted origin could carry the link (never the
      // request's own host): spend no token and no cooldown.
      log.warn("Verify-access resend skipped: email delivery or PUBLIC_APP_URL is not configured");
      return jsonResponse({ message: VERIFY_ACCESS_RESEND_MESSAGE });
    }
    const reissued = await reissueAccessClaimToken(pool, email);
    const link = reissued ? buildVerifyAccessUrl(reissued.token) : null;
    if (reissued && link) {
      try {
        await sender.send({
          to: reissued.email,
          ...buildVerifyAccessEmail(reissued.name, link, ACCESS_CLAIM_LINK_TTL_HOURS),
        });
        log.info("Verify-access email resent", { user_id: reissued.userId });
      } catch (error) {
        // Same answer as every other outcome; the link that never left is withdrawn, so `status`
        // tells the owner it did not arrive, and they can ask again after the cooldown.
        log.error("Verify-access email resend failed", { user_id: reissued.userId, error: String(error) });
        await withdrawUndeliveredClaimLink(pool, reissued.userId, reissued.token);
      }
    }
    return jsonResponse({ message: VERIFY_ACCESS_RESEND_MESSAGE });
  }

  return { handleVerifyAccessStatus, handleVerifyAccessResend };
}
