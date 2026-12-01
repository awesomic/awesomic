/**
 * Security claim on an existing Studio account: the account must be re-proved by its mailbox
 * before anyone uses it again.
 *
 * WHY: a Studio password signup never proves its email, and the Marketplace's own
 * `email_verified` is stamped on invites and setup flows, so neither says who controls the
 * mailbox. When an admin sync connects such an account to a paying Marketplace company, whoever
 * planted the account under that email (a pre-account takeover) must lose it, and the real owner
 * must get in. The claim does both in the sync's own transaction:
 *
 * - `email_verified = TRUE` and a fresh set-password token, so the emailed link works;
 * - the password is cleared, every session is deleted and every connect grant (personal access
 *   keys and the MCP/OAuth connections to Claude, ChatGPT, …) is revoked with its tokens, and
 *   native push tokens are dropped so a planted device stops receiving the account's pushes;
 * - `security_claim_pending_at` is set.
 *
 * Nothing else is touched: chats, projects, files, sites, schedules and in-flight agent turns
 * (they authenticate with per-turn runtime tokens, not with the user's sessions) keep running.
 *
 * A pending claim blocks every sign-in (`assertNoPendingAccessClaim`, called where every session
 * is issued) until the owner proves the mailbox: setting a password from an emailed link, or a
 * social sign-in whose verified email is the account's own (`clearAccessClaim`).
 */
import type { PgPool } from "@/db/pool.ts";
import { WorkerError } from "@/shared/errors.ts";
import { generateToken } from "./helpers.ts";

/** The page a claimed account is sent to. The UI mounts it (`ui/src/App.tsx`). */
export const VERIFY_ACCESS_PATH = "/verify-access";

/** The wire code the UI routes to `/verify-access` on. `ui/src/lib/verify-access.ts` reads it. */
export const ACCESS_VERIFICATION_REQUIRED = "ACCESS_VERIFICATION_REQUIRED";

/**
 * How long a claim's set-password link lives. Longer than an ordinary reset (1 hour): the customer
 * did not ask for this email, and the account stays locked whatever the link's age, so a longer
 * window costs nothing and saves a resend. Same window as the email verification link.
 */
export const ACCESS_CLAIM_LINK_TTL_HOURS = 24;

/** The minimum gap between two claim emails to one account, enforced in the database. */
export const ACCESS_CLAIM_RESEND_INTERVAL_SECONDS = 60;

export class AccessVerificationRequiredError extends WorkerError {
  constructor() {
    super("Verify your access to continue.", ACCESS_VERIFICATION_REQUIRED, 403);
    this.name = "AccessVerificationRequiredError";
  }
}

type Queryable = Pick<PgPool, "query">;

/**
 * Claim `userId` inside the caller's transaction. Returns the set-password token the security
 * email carries; the caller sends that email only after its transaction commits.
 */
export async function claimAccountInTransaction(client: Queryable, userId: string): Promise<{ token: string }> {
  const token = generateToken();
  const claimed = await client.query(
    `UPDATE users
        SET email_verified = TRUE,
            password_hash = NULL,
            verification_token = $2,
            verification_token_created_at = NOW(),
            security_claim_pending_at = NOW(),
            updated_at = NOW()
      WHERE id = $1 AND disabled = FALSE`,
    [userId, token],
  );
  if ((claimed.rowCount ?? 0) !== 1) throw new Error("The account to claim could not be updated");
  // Web push subscriptions hang off sessions and go with them (ON DELETE CASCADE).
  await client.query("DELETE FROM sessions WHERE user_id = $1", [userId]);
  await client.query(
    "DELETE FROM connect_tokens WHERE grant_id IN (SELECT id FROM connect_grants WHERE user_id = $1)",
    [userId],
  );
  await client.query(
    "UPDATE connect_grants SET revoked_at = COALESCE(revoked_at, NOW()) WHERE user_id = $1 AND revoked_at IS NULL",
    [userId],
  );
  await client.query("DELETE FROM native_push_tokens WHERE user_id = $1", [userId]);
  // The marketing visits linked before the mailbox was proven may be whoever squatted the
  // address; the owner's own visit is linked again when they set the password and sign in.
  await client.query("DELETE FROM user_marketing_visitors WHERE user_id = $1", [userId]);
  // So is the ChatGPT ad click recorded at that sign-up, with its IP address and user agent.
  await client.query("DELETE FROM openai_ads_leads WHERE user_id = $1", [userId]);
  // And the ad conversions recorded for that sign-up, which carry its email and ad click.
  await client.query("DELETE FROM ad_conversions WHERE user_id = $1", [userId]);
  return { token };
}

/** Whether `userId` has a pending claim. */
export async function accessClaimPending(db: Queryable, userId: string): Promise<boolean> {
  const found = await db.query<{ pending: boolean }>(
    "SELECT security_claim_pending_at IS NOT NULL AS pending FROM users WHERE id = $1",
    [userId],
  );
  return found.rows[0]?.pending === true;
}

/** The one refusal every session issuer raises for a claimed account. */
export async function assertNoPendingAccessClaim(db: Queryable, userId: string): Promise<void> {
  if (await accessClaimPending(db, userId)) throw new AccessVerificationRequiredError();
}

/**
 * Clear the claim of `userId` once its mailbox is proved by a social provider asserting
 * `verifiedEmail`. The address must be the account's own, compared case-insensitively. The
 * claim's outstanding set-password link is spent too: the claim it was for is over.
 */
export async function clearAccessClaimByVerifiedEmail(
  db: Queryable,
  userId: string,
  verifiedEmail: string,
): Promise<boolean> {
  const cleared = await db.query(
    `UPDATE users
        SET security_claim_pending_at = NULL, verification_token = NULL, verification_token_created_at = NULL,
            updated_at = NOW()
      WHERE id = $1 AND LOWER(email) = LOWER($2) AND disabled = FALSE AND security_claim_pending_at IS NOT NULL`,
    [userId, verifiedEmail],
  );
  return (cleared.rowCount ?? 0) > 0;
}

/**
 * A new set-password token for a claimed account, at most once per
 * `ACCESS_CLAIM_RESEND_INTERVAL_SECONDS`. The cooldown lives in the same conditional UPDATE as the
 * token, so two concurrent resends cannot both pass it. Null when the email has no pending claim,
 * the account is disabled, or the last link is too recent.
 */
export async function reissueAccessClaimToken(
  db: Queryable,
  email: string,
): Promise<{ userId: string; email: string; name: string | null; token: string } | null> {
  const token = generateToken();
  const reissued = await db.query<{ id: string; email: string; name: string | null }>(
    `UPDATE users
        SET verification_token = $2, verification_token_created_at = NOW()
      WHERE id = (
              SELECT id FROM users
               WHERE LOWER(email) = LOWER($1) AND security_claim_pending_at IS NOT NULL AND disabled = FALSE
               ORDER BY created_at ASC LIMIT 1
            )
        AND (verification_token_created_at IS NULL
             OR verification_token_created_at < NOW() - make_interval(secs => $3))
      RETURNING id, email, name`,
    [email.trim(), token, ACCESS_CLAIM_RESEND_INTERVAL_SECONDS],
  );
  const row = reissued.rows[0];
  return row ? { userId: row.id, email: row.email, name: row.name, token } : null;
}

/**
 * A claim's set-password email could not be delivered: withdraw the link it would have carried, so
 * "Verify your access" can say honestly that no link is out ({@link accessClaimStateForEmail}). The
 * token's timestamp stays, so the resend cooldown still counts from this attempt. Only `token`
 * itself is withdrawn: a newer link sent in the meantime stays valid.
 */
export async function withdrawUndeliveredClaimLink(db: Queryable, userId: string, token: string): Promise<void> {
  await db.query(
    `UPDATE users SET verification_token = NULL
      WHERE id = $1 AND verification_token = $2 AND security_claim_pending_at IS NOT NULL`,
    [userId, token],
  );
}

/**
 * Whether `email` belongs to an account with a pending claim, and whether a set-password link that
 * still works is out to its mailbox (null when no claim is pending).
 */
export async function accessClaimStateForEmail(
  db: Queryable,
  email: string,
): Promise<{ pending: boolean; linkSent: boolean | null }> {
  const found = await db.query<{ link_sent: boolean }>(
    `SELECT verification_token IS NOT NULL
              AND verification_token_created_at > NOW() - make_interval(hours => $2) AS link_sent
       FROM users
      WHERE LOWER(email) = LOWER($1) AND security_claim_pending_at IS NOT NULL AND disabled = FALSE
      ORDER BY created_at ASC LIMIT 1`,
    [email.trim(), ACCESS_CLAIM_LINK_TTL_HOURS],
  );
  const row = found.rows[0];
  return row ? { pending: true, linkSent: row.link_sent === true } : { pending: false, linkSent: null };
}
