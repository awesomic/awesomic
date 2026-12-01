import { ForbiddenError } from "@/shared/errors.ts";

/**
 * The caller fields the guard reads. `AuthContext` (`api/middleware/auth.ts`) satisfies it, and
 * so does a narrower caller type, so code outside `api/` (the `modules/` tree) can use the guard
 * without importing the API layer.
 */
export interface RealAdminCandidate {
  userRole: string;
  impersonatedByUserId?: string | null;
}

/**
 * A real admin, never an impersonated session: the one platform-admin guard admin routes share.
 * Only the platform role counts; a team admin (`teamRole`) is not an admin here.
 *
 * The role check alone does not close the impersonation hole: an impersonated session resolves the
 * impersonated user's role (`auth.ts` reads `row.user_role`), so impersonating a plain user fails
 * the role check, and impersonating an admin is refused before a session is ever created ("Cannot
 * impersonate another admin account"). The second check is kept as the fail-closed half: it costs
 * one comparison, and if either of those rules is ever relaxed this must not silently inherit the
 * hole.
 *
 * The refusal sentence belongs to the caller: each route says what its own action may not do while
 * impersonating.
 */
export function requireRealAdmin(ctx: RealAdminCandidate, refusal: string): void {
  if (ctx.userRole !== "admin") throw new ForbiddenError("Admin access required");
  if (ctx.impersonatedByUserId) throw new ForbiddenError(refusal);
}
