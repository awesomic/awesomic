import type { PgPool } from "@/db/pool.ts";

/** How a session was issued. Mirrors `user_sign_ins_method_check` (migrations 380, 497). */
export const SIGN_IN_METHODS = [
  "password",
  "register",
  "email_verify",
  "access_claim",
  "google",
  "facebook",
  "linkedin",
  "marketplace",
  "dev_login",
  "qr_login",
  "impersonation",
  // The one-time code `./awesomic open` prints (`POST /auth/signin-code`).
  "signin_code",
] as const;
export type SignInMethod = (typeof SIGN_IN_METHODS)[number];

/**
 * One row per issued session. Runs on the issuer's client so it commits or rolls back with the
 * session. The team is the user's current team, read after the issuer's `ensureUserHasTeam`.
 */
export async function recordSignIn(
  db: Pick<PgPool, "query">,
  args: { userId: string; method: SignInMethod; impersonatedByUserId?: string | null },
): Promise<void> {
  await db.query(
    `INSERT INTO user_sign_ins (user_id, team_id, method, impersonated_by_user_id)
     VALUES ($1, (SELECT team_id FROM users WHERE id = $1), $2, $3)`,
    [args.userId, args.method, args.impersonatedByUserId ?? null],
  );
}
