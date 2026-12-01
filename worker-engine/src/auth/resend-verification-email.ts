import { generateToken } from "@/auth/helpers.ts";
import type { PgPool } from "@/db/pool.ts";

// Database admission covers concurrent sign-ins across worker processes.
const VERIFICATION_RESEND_INTERVAL_SECONDS = 60;

/** Only call after verifying the account password. Never issues a session. */
export async function resendVerificationEmail(
  pool: PgPool,
  userId: string,
  send: (token: string) => Promise<void>,
): Promise<boolean> {
  const token = generateToken();
  const result = await pool.query<{ verification_token: string }>(
    `UPDATE users
        SET verification_token = $2, verification_token_created_at = NOW()
      WHERE id = $1 AND email_verified = FALSE AND disabled = FALSE
        AND (verification_token_created_at IS NULL
          OR verification_token_created_at <= NOW() - ($3 * INTERVAL '1 second'))
      RETURNING verification_token`,
    [userId, token, VERIFICATION_RESEND_INTERVAL_SECONDS],
  );
  if (!result.rows[0]) return false;

  // Persist before delivery so a fast email click can use the link. A failed
  // send still consumes the minute, bounding retries during provider outages.
  await send(result.rows[0].verification_token);
  return true;
}
