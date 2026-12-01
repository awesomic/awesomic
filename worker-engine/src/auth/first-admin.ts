import { hashPassword, isValidEmail } from "@/auth/helpers.ts";
import { ensureUserHasTeam } from "@/auth/personal-team.ts";
import type { PgPool } from "@/db/pool.ts";
import { ValidationError, WorkerError } from "@/shared/errors.ts";

export interface FirstAdminInput {
  email: string;
  name: string;
  password: string;
}

/** Thrown when the instance already has an account, so no first admin can be created. */
export class InstallDoneError extends WorkerError {
  constructor() {
    super("This Studio is already set up. Sign in, or ask an admin for an invite.", "INSTALL_DONE", 409);
    this.name = "InstallDoneError";
  }
}

/**
 * Create the instance's first account: a verified platform admin who owns a
 * personal workspace. One transaction under a table lock, so two concurrent
 * installs cannot both succeed and a failure leaves the table empty.
 *
 * Both first-run paths call this: `POST /auth/install` (behind the one-time
 * setup code) and `scripts/create-admin.ts` (shell access to the host).
 */
export async function createFirstAdmin(
  pool: PgPool,
  input: FirstAdminInput,
): Promise<{ userId: string; teamId: string }> {
  const email = input.email.trim().toLowerCase();
  const name = input.name.trim();
  if (!isValidEmail(email)) throw new ValidationError("A valid email is required", { email: "must be a valid email" });
  if (!name) throw new ValidationError("A name is required", { name: "must be a non-empty string" });
  if (input.password.length < 8) {
    throw new ValidationError("Password must be at least 8 characters", { password: "minimum 8 characters" });
  }

  const passwordHash = await hashPassword(input.password);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Serialize concurrent runs; the empty-table check must see committed state.
    await client.query("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE");
    const existing = await client.query(`SELECT 1 FROM users LIMIT 1`);
    if (existing.rows.length > 0) throw new InstallDoneError();
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, name, email_verified, role)
       VALUES ($1, $2, $3, TRUE, 'admin')
       RETURNING id`,
      [email, passwordHash, name],
    );
    const userId = inserted.rows[0]!.id;
    const teamId = await ensureUserHasTeam(client as unknown as PgPool, { userId, name, email });
    await client.query("COMMIT");
    return { userId, teamId };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
