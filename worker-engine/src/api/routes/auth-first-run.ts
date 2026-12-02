/**
 * The two first-run account routes around the no-form setup link.
 *
 * POST /auth/signin-code {code} — public. Signs the owner back in with the one-time code
 *   `./awesomic open` printed (`auth/signin-code.ts`): constant-time compare, ten minutes, single
 *   use. It signs in the instance's first platform admin (the oldest `role = 'admin'` account).
 *   Wrong, used or expired → 403 `SIGNIN_CODE_INVALID`. The shared pre-auth limit (60 mutations per
 *   minute per IP, `api/pre-auth-mutation-rate-limit.ts`) applies like to every public POST, and the
 *   cross-site guard treats it as a session-issuing route.
 *
 * POST /auth/me/credentials {email, password} — signed in. Gives the setup-link owner a real email
 *   and password, once: only while the account's email is a placeholder and it has no password;
 *   otherwise 409 `CREDENTIALS_ALREADY_SET`. The email is validated and lowercased like the
 *   first-admin form, must be free (409 `EMAIL_TAKEN`) and stays verified: the owner proved
 *   control of the Studio with the setup link. Answers `{email, email_placeholder: false}`.
 */

import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse, readSensitiveJsonBody } from "@/api/utils.ts";
import { assertOwnerPassword, parseOwnerEmail } from "@/auth/first-admin.ts";
import { hashPassword } from "@/auth/helpers.ts";
import { isPlaceholderEmail } from "@/auth/placeholder-email.ts";
import { consumeSigninCode, FIRST_PLATFORM_ADMIN_SQL } from "@/auth/signin-code.ts";
import type { PgPool } from "@/db/pool.ts";
import { ForbiddenError, UnauthorizedError, WorkerError } from "@/shared/errors.ts";

export const SIGNIN_CODE_PATH = "/auth/signin-code";
export const CREDENTIALS_PATH = "/auth/me/credentials";

export class SigninCodeInvalidError extends WorkerError {
  constructor() {
    super(
      "That sign-in link timed out or was already used. No problem — run `./awesomic open` for a fresh one.",
      "SIGNIN_CODE_INVALID",
      403,
    );
    this.name = "SigninCodeInvalidError";
  }
}

export class CredentialsAlreadySetError extends WorkerError {
  constructor() {
    super("This account already has an email and password. Change them in Settings.", "CREDENTIALS_ALREADY_SET", 409);
    this.name = "CredentialsAlreadySetError";
  }
}

export class EmailTakenError extends WorkerError {
  constructor() {
    super("Another account already uses that email. Try a different one.", "EMAIL_TAKEN", 409);
    this.name = "EmailTakenError";
  }
}

export function createSigninCodeHandler(deps: {
  pool: Pick<PgPool, "query">;
  issueSession: (req: Request, userId: string) => Promise<Response>;
  /** Tests point these at a temp file and a fixed clock; the worker uses the data volume and now. */
  codePath?: string;
  now?: () => number;
}) {
  return async function handleSigninCode(req: Request): Promise<Response> {
    const body = await readSensitiveJsonBody(req);
    if (!(await consumeSigninCode(body.code, { codePath: deps.codePath, now: deps.now }))) {
      throw new SigninCodeInvalidError();
    }
    const admin = (await deps.pool.query<{ id: string }>(FIRST_PLATFORM_ADMIN_SQL)).rows[0];
    if (!admin) throw new SigninCodeInvalidError();
    return deps.issueSession(req, admin.id);
  };
}

const UNIQUE_VIOLATION = "23505";

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === UNIQUE_VIOLATION;
}

export function createSetCredentialsHandler(pool: Pick<PgPool, "query">) {
  return async function handleSetCredentials(req: Request, ctx: AuthContext): Promise<Response> {
    // Support staff impersonating someone must never set that person's sign-in.
    if (ctx.impersonatedByUserId) throw new ForbiddenError("Credentials cannot be set while impersonating");
    const body = await readSensitiveJsonBody(req);
    const current = (
      await pool.query<{ email: string; has_password: boolean }>(
        `SELECT email, password_hash IS NOT NULL AS has_password FROM users WHERE id = $1 AND disabled = FALSE`,
        [ctx.userId],
      )
    ).rows[0];
    if (!current) throw new UnauthorizedError("User not found");
    if (current.has_password || !isPlaceholderEmail(current.email)) throw new CredentialsAlreadySetError();

    const email = parseOwnerEmail(typeof body.email === "string" ? body.email : "");
    const password = typeof body.password === "string" ? body.password : "";
    assertOwnerPassword(password);
    const taken = await pool.query(`SELECT 1 FROM users WHERE email = $1 AND id <> $2 LIMIT 1`, [email, ctx.userId]);
    if (taken.rows.length > 0) throw new EmailTakenError();

    const passwordHash = await hashPassword(password);
    try {
      // Compare-and-set on the placeholder state just read, so two concurrent requests cannot both write.
      const updated = await pool.query(
        `UPDATE users SET email = $2, password_hash = $3, email_verified = TRUE
          WHERE id = $1 AND disabled = FALSE AND password_hash IS NULL AND email = $4
          RETURNING id`,
        [ctx.userId, email, passwordHash, current.email],
      );
      if (updated.rows.length === 0) throw new CredentialsAlreadySetError();
    } catch (error) {
      if (isUniqueViolation(error)) throw new EmailTakenError();
      throw error;
    }
    return jsonResponse({ email, email_placeholder: false });
  };
}
