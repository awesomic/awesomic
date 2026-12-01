import { STORAGE_KEYS } from "./storage-keys";

/**
 * A sign-in request scanned while this device was signed out, held until it
 * signs in, so the approve screen opens right after sign-in instead of asking
 * for a second scan. It lives in this tab's sessionStorage so a social sign-in's
 * full-page round trip keeps it; it never reaches a URL, is taken once, and dies
 * with the request. A sign-in that runs `navigateAfterAuth` (password, register,
 * verify email, a QR claim) takes it; a social sign-in, which returns through a
 * full page load, is picked up by `resumeHeldQrApprovalOnStart` once the app starts.
 */

/** A sign-in request lives 2 minutes on the server; a hold never outlives it. */
export const QR_HELD_APPROVAL_MS = 2 * 60 * 1000;

export function holdQrApproval(code: string, now = Date.now()): void {
  try {
    sessionStorage.setItem(STORAGE_KEYS.qrHeldApproval, JSON.stringify({ code, until: now + QR_HELD_APPROVAL_MS }));
  } catch {
    // No storage (private mode): the person scans again after signing in.
  }
}

/** The held code, once; null when none is held, it has expired, or the stored value is malformed. */
export function takeHeldQrApproval(now = Date.now()): string | null {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(STORAGE_KEYS.qrHeldApproval);
    sessionStorage.removeItem(STORAGE_KEYS.qrHeldApproval);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const held = JSON.parse(raw) as { code?: unknown; until?: unknown };
    return typeof held.code === "string" && typeof held.until === "number" && held.until > now ? held.code : null;
  } catch {
    return null;
  }
}
