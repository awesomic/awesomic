import * as v from "valibot";
import type { AuthUser, Impersonator } from "../api/auth";
import { STORAGE_KEYS } from "../lib/storage-keys";

/**
 * Impersonation has two halves that live in different places.
 *
 * Whether this session *is* an impersonation belongs to the server: it is a
 * column on the session row, and `GET /auth/me` reports it. Every tab, window
 * and reload reads it from there, so the banner and the exit never depend on
 * which tab started the impersonation.
 *
 * The way *back* belongs to the one tab that started it: the admin's own token,
 * kept in that tab's sessionStorage. Only that tab can switch straight back to
 * the admin; any other tab ends the impersonation and asks the admin to sign in
 * again (see `IMPERSONATION_ENDED_LOGIN_PATH`).
 */

/** Where a tab without the admin's token sends the admin after ending an impersonation. */
export const IMPERSONATION_ENDED_NOTICE_PARAM = "notice";
export const IMPERSONATION_ENDED_NOTICE_VALUE = "impersonation_ended";
export const IMPERSONATION_ENDED_MESSAGE = "Impersonation ended. Sign in again to return to the admin.";
export const IMPERSONATION_RETURN_PATH = "/admin/users";
export const IMPERSONATION_ENDED_LOGIN_PATH = `/login?${new URLSearchParams({
  return_to: IMPERSONATION_RETURN_PATH,
  [IMPERSONATION_ENDED_NOTICE_PARAM]: IMPERSONATION_ENDED_NOTICE_VALUE,
}).toString()}`;

export function isImpersonationEndedNotice(params: URLSearchParams): boolean {
  return params.get(IMPERSONATION_ENDED_NOTICE_PARAM) === IMPERSONATION_ENDED_NOTICE_VALUE;
}

const StoredAdminSchema = v.object({
  id: v.string(),
  email: v.string(),
  name: v.string(),
  role: v.literal("admin"),
});

/** The admin who started an impersonation in this tab, if this tab holds their way back. */
export function readStoredImpersonator(): Impersonator | null {
  try {
    if (!sessionStorage.getItem(STORAGE_KEYS.impersonationAdminToken)) return null;
    const raw = sessionStorage.getItem(STORAGE_KEYS.impersonationAdminUser);
    if (!raw) return null;
    const parsed = v.safeParse(StoredAdminSchema, JSON.parse(raw) as unknown);
    if (!parsed.success) return null;
    const { id, email, name } = parsed.output;
    return { id, email, name };
  } catch {
    return null;
  }
}

/** This tab's way back to the admin: their token, only while their identity is stored beside it. */
export function readStoredAdminToken(): string | null {
  try {
    return readStoredImpersonator() ? sessionStorage.getItem(STORAGE_KEYS.impersonationAdminToken) : null;
  } catch {
    return null;
  }
}

export function clearStoredImpersonation(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEYS.impersonationAdminToken);
    sessionStorage.removeItem(STORAGE_KEYS.impersonationAdminUser);
  } catch {
    /* ignore storage access errors */
  }
}

/**
 * Keep the way back only when the server says this session is an impersonation
 * started by the same admin. A session that is not an impersonation, or one some
 * other admin started, leaves a stored token that is not this tab's to use.
 */
export function reconcileStoredImpersonation(serverImpersonator: Impersonator | null): void {
  if (!serverImpersonator || readStoredImpersonator()?.id !== serverImpersonator.id) clearStoredImpersonation();
}

export function storeImpersonator(token: string, user: AuthUser): Impersonator {
  if (user.role !== "admin") {
    throw new Error("Admin session required");
  }
  const impersonator = { id: user.id, email: user.email, name: user.name };
  try {
    if (!sessionStorage.getItem(STORAGE_KEYS.impersonationAdminToken)) {
      sessionStorage.setItem(STORAGE_KEYS.impersonationAdminToken, token);
      sessionStorage.setItem(
        STORAGE_KEYS.impersonationAdminUser,
        JSON.stringify({ ...impersonator, role: "admin" as const }),
      );
    }
  } catch {
    /* ignore storage access errors */
  }
  return readStoredImpersonator() ?? impersonator;
}
