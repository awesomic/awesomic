import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { parseOnboardingPatch, parseStoredOnboarding } from "@/onboarding/onboarding-state.ts";
import { UnauthorizedError } from "@/shared/index.ts";

export const ONBOARDING_ROUTE_PATH = "/auth/me/onboarding";

export const UPDATE_ONBOARDING_SQL = `UPDATE users
    SET onboarding = onboarding || $2::jsonb
  WHERE id = $1 AND disabled = FALSE
  RETURNING onboarding`;

export const READ_ONBOARDING_SQL = `SELECT onboarding FROM users WHERE id = $1 AND disabled = FALSE`;

type OnboardingDb = Pick<PgPool, "query">;

export function createOnboardingHandlers(db: OnboardingDb, now: () => Date = () => new Date()) {
  async function handleUpdateOnboarding(req: Request, ctx: AuthContext): Promise<Response> {
    const patch = parseOnboardingPatch(await readJsonBody(req), now());
    // Support staff impersonating a client must not answer the client's own
    // first-run Welcome: report the stored state and leave it untouched.
    const result = ctx.impersonatedByUserId
      ? await db.query<{ onboarding: unknown }>(READ_ONBOARDING_SQL, [ctx.userId])
      : await db.query<{ onboarding: unknown }>(UPDATE_ONBOARDING_SQL, [ctx.userId, JSON.stringify(patch)]);
    const row = result.rows[0];
    if (!row) throw new UnauthorizedError("User not found");
    return jsonResponse({ onboarding: parseStoredOnboarding(row.onboarding) });
  }

  return { handleUpdateOnboarding };
}
