import { ApiError } from "@/api/client";
import { STORAGE_KEYS } from "./storage-keys";

/**
 * "Verify your access": the step an account takes after a Marketplace sync claimed it (signed it out
 * everywhere and emailed its owner a set-password link). The worker owns the claim
 * (`worker-engine/src/auth/access-claim.ts`); these literals cross that boundary.
 */

/** The page a claimed account lands on. Mirrors `VERIFY_ACCESS_PATH` in the worker. */
export const VERIFY_ACCESS_PATH = "/verify-access";

/** The error code every sign-in answers a claimed account with. Mirrors `ACCESS_VERIFICATION_REQUIRED`. */
const ACCESS_VERIFICATION_REQUIRED = "ACCESS_VERIFICATION_REQUIRED";

/** `?purpose=` on the emailed set-password link. Mirrors `VERIFY_ACCESS_LINK_PURPOSE`. */
export const VERIFY_ACCESS_LINK_PURPOSE = "verify_access";

/** Whether a failed sign-in means "verify your access" rather than a wrong password. */
export function isAccessVerificationRequired(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 403) return false;
  const body = error.body as { code?: unknown } | null | undefined;
  return body?.code === ACCESS_VERIFICATION_REQUIRED;
}

/** The error code a password sign-in answers when it emailed a migrated account its set-password link. Mirrors `STUDIO_PASSWORD_LINK_SENT`. */
const STUDIO_PASSWORD_LINK_SENT = "STUDIO_PASSWORD_LINK_SENT";

/**
 * A client migrated from the Marketplace has no Studio password yet, so their password sign-in emails them the
 * set-password link instead of failing. Returns what the sign-in page shows: the server's sentence, and the link
 * itself only on a local checkout without an email service. Null for any other failure.
 */
export function studioPasswordLinkSent(error: unknown): { message: string; resetUrl: string | null } | null {
  if (!(error instanceof ApiError) || error.status !== 403) return null;
  const body = error.body as { code?: unknown; message?: unknown; reset_url?: unknown } | null | undefined;
  if (body?.code !== STUDIO_PASSWORD_LINK_SENT || typeof body.message !== "string") return null;
  return { message: body.message, resetUrl: typeof body.reset_url === "string" ? body.reset_url : null };
}

/**
 * Whether a set-password link is out to the claimed mailbox, as `/auth/verify-access/status` reports
 * it. `unknown` covers an email with no pending claim and a status that could not be read: the page
 * then promises nothing.
 */
export type VerifyAccessLinkState = "sent" | "not_sent" | "unknown";

export function verifyAccessLinkState(status: {
  verifyAccess: boolean;
  linkSent: boolean | null;
}): VerifyAccessLinkState {
  if (!status.verifyAccess || status.linkSent === null) return "unknown";
  return status.linkSent ? "sent" : "not_sent";
}

/**
 * `sam@acme.com` → `s•••@acme.com`: enough for the owner to recognise their address, not enough
 * to read it off a shared screen. Anything that is not an address is masked whole.
 */
export function maskEmail(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf("@");
  if (at < 1 || at === trimmed.length - 1) return "•••";
  return `${trimmed[0]}•••${trimmed.slice(at)}`;
}

function sessionStore(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** Remember the email that may have to verify its access, for `/login` and `/verify-access`. */
export function rememberVerifyAccessEmail(email: string | null | undefined): void {
  const value = email?.trim();
  if (!value) return;
  try {
    sessionStore()?.setItem(STORAGE_KEYS.verifyAccessEmail, value);
  } catch {
    // Storage may be unavailable in private or embedded contexts; the page then asks for the email.
  }
}

export function readVerifyAccessEmail(): string | null {
  try {
    return sessionStore()?.getItem(STORAGE_KEYS.verifyAccessEmail)?.trim() || null;
  } catch {
    return null;
  }
}

export function forgetVerifyAccessEmail(): void {
  try {
    sessionStore()?.removeItem(STORAGE_KEYS.verifyAccessEmail);
  } catch {
    // Nothing to forget when storage is unavailable.
  }
}
