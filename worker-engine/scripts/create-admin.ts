#!/usr/bin/env bun
/**
 * Create the first admin of a Studio from the host shell, or reset a password
 * without a mail sender. Shell access to the worker container already means
 * owner authority, so neither path asks for the install setup code.
 *
 * Create (only while the users table is empty, and only in invite-only mode —
 * an open sign-up instance creates its owner on /install instead):
 *   printf '%s' "$P" | docker compose exec -T worker \
 *     bun run scripts/create-admin.ts --email you@example.com --name "Your Name"
 *
 * Reset an existing account's password (any admission mode):
 *   printf '%s' "$P" | docker compose exec -T worker \
 *     bun run scripts/create-admin.ts --reset-password you@example.com
 *
 * The password is always read from stdin. Exit codes: 0 done, 1 refused or
 * failed, 3 already installed (create only).
 */

import Redis from "ioredis";
import pg from "pg";
import { loginFailKey } from "../src/api/lib/login-lockout.ts";
import { createFirstAdmin, InstallDoneError } from "../src/auth/first-admin.ts";
import { hashPassword } from "../src/auth/helpers.ts";
import { parseInternalAdmissionMode } from "../src/auth/internal-admission.ts";
import type { PgPool } from "../src/db/pool.ts";

export const EXIT_ALREADY_INSTALLED = 3;
export const INVITE_ONLY_REFUSAL =
  "Refusing to run: set INTERNAL_ADMISSION_MODE=invite-only or create the owner on /install";

export interface CreateAdminArgs {
  email: string;
  name: string;
  resetPasswordEmail: string;
  password: string;
}

export function parseCreateAdminArgs(argv: string[], password: string): CreateAdminArgs {
  const flag = (name: string) => {
    const index = argv.indexOf(name);
    return index >= 0 ? (argv[index + 1] ?? "") : "";
  };
  return { email: flag("--email"), name: flag("--name"), resetPasswordEmail: flag("--reset-password"), password };
}

/** Clears the sign-in lockout counter `auth.ts` keeps in Redis for an email. */
export type ClearLoginLockout = (lockoutKey: string) => Promise<void>;

/**
 * Set a new password for an existing account, as the emailed reset link does: the reset
 * token and any pending access claim end, every session ends, and the sign-in lockout
 * clears so the owner can sign in at once. Never creates an account.
 */
export async function resetPassword(
  pool: PgPool,
  email: string,
  password: string,
  clearLockout?: ClearLoginLockout,
): Promise<void> {
  if (password.length < 8) throw new Error("Password must be at least 8 characters");
  const normalized = email.trim().toLowerCase();
  const passwordHash = await hashPassword(password);
  const result = await pool.query<{ id: string }>(
    `UPDATE users SET password_hash = $2, verification_token = NULL, verification_token_created_at = NULL,
            security_claim_pending_at = NULL
      WHERE email = $1 RETURNING id`,
    [normalized, passwordHash],
  );
  const userId = result.rows[0]?.id;
  if (!userId) throw new Error("No account has that email; --reset-password never creates one");
  await pool.query(`DELETE FROM sessions WHERE user_id = $1`, [userId]);
  await clearLockout?.(loginFailKey(normalized));
}

/** Runs one CLI invocation and returns its exit code and the line to print. */
export async function runCreateAdmin(
  pool: PgPool,
  args: CreateAdminArgs,
  admissionModeEnv: string | undefined,
  clearLockout?: ClearLoginLockout,
): Promise<{ code: number; message: string }> {
  try {
    if (args.resetPasswordEmail) {
      await resetPassword(pool, args.resetPasswordEmail, args.password, clearLockout);
      return { code: 0, message: `Password reset for ${args.resetPasswordEmail.trim().toLowerCase()}` };
    }
    if (parseInternalAdmissionMode(admissionModeEnv) !== "invite-only") {
      return { code: 1, message: INVITE_ONLY_REFUSAL };
    }
    const { userId, teamId } = await createFirstAdmin(pool, args);
    return { code: 0, message: `Created first admin user=${userId} team=${teamId}` };
  } catch (error) {
    if (error instanceof InstallDoneError) {
      return { code: EXIT_ALREADY_INSTALLED, message: "Already installed: invite teammates from Team settings" };
    }
    return { code: 1, message: error instanceof Error ? error.message : String(error) };
  }
}

if (import.meta.main) {
  const password = (await Bun.stdin.text()).replace(/\r?\n$/, "");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const redis = process.env.REDIS_URL ? new Redis(process.env.REDIS_URL, { lazyConnect: true }) : null;
  try {
    const args = parseCreateAdminArgs(process.argv.slice(2), password);
    const clearLockout: ClearLoginLockout | undefined = redis
      ? async (key) => {
          await redis.connect();
          await redis.del(key);
        }
      : undefined;
    const { code, message } = await runCreateAdmin(pool, args, process.env.INTERNAL_ADMISSION_MODE, clearLockout);
    (code === 0 ? console.log : console.error)(message);
    process.exitCode = code;
  } finally {
    await pool.end();
    redis?.disconnect();
  }
}
