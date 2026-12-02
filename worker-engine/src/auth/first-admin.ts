import { hashPassword, isValidEmail } from "@/auth/helpers.ts";
import { ensureUserHasTeam } from "@/auth/personal-team.ts";
import { isPlaceholderEmail, placeholderOwnerEmail } from "@/auth/placeholder-email.ts";
import { readAwesomicConnection } from "@/awesomic-cloud/connection-store.ts";
import type { PgPool } from "@/db/pool.ts";
import { ValidationError, WorkerError } from "@/shared/errors.ts";

export interface FirstAdminCredentials {
  email: string;
  name: string;
  password: string;
}

/**
 * The setup link alone: an owner named "Owner" with no password and a placeholder email
 * (`owner@<instance-id>.invalid`) they replace later in Settings. Opening the link is the proof.
 */
export const SETUP_LINK_OWNER = { kind: "setup_link_owner" } as const;

export type FirstAdminInput = FirstAdminCredentials | typeof SETUP_LINK_OWNER;

/** The name the setup-link owner starts with. */
export const SETUP_LINK_OWNER_NAME = "Owner";

/** A real owner email, normalized, validated the way the first-admin form always has. */
export function parseOwnerEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (!isValidEmail(email) || isPlaceholderEmail(email)) {
    throw new ValidationError("A valid email is required", { email: "must be a valid email" });
  }
  return email;
}

export function assertOwnerPassword(password: string): void {
  if (password.length < 8) {
    throw new ValidationError("Password must be at least 8 characters", { password: "minimum 8 characters" });
  }
}

interface NewAdminRow {
  email: string | null;
  name: string;
  passwordHash: string | null;
  onboarding: Record<string, unknown>;
}

async function newAdminRow(input: FirstAdminInput): Promise<NewAdminRow> {
  if ("kind" in input) {
    // The setup link lands the owner straight in the composer, so the welcome stories stay closed.
    const welcome = { status: "skipped", at: new Date().toISOString() };
    return { email: null, name: SETUP_LINK_OWNER_NAME, passwordHash: null, onboarding: { welcome } };
  }
  const email = parseOwnerEmail(input.email);
  const name = input.name.trim();
  if (!name) throw new ValidationError("A name is required", { name: "must be a non-empty string" });
  assertOwnerPassword(input.password);
  return { email, name, passwordHash: await hashPassword(input.password), onboarding: {} };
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
 * setup code, with or without the owner's details) and `scripts/create-admin.ts`
 * (shell access to the host).
 */
export async function createFirstAdmin(
  pool: PgPool,
  input: FirstAdminInput,
): Promise<{ userId: string; teamId: string }> {
  const row = await newAdminRow(input);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Serialize concurrent runs; the empty-table check must see committed state.
    await client.query("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE");
    const existing = await client.query(`SELECT 1 FROM users LIMIT 1`);
    if (existing.rows.length > 0) throw new InstallDoneError();
    // The placeholder is unique per Studio: its instance id (created on first read).
    const email = row.email ?? placeholderOwnerEmail((await readAwesomicConnection(client)).instanceId);
    const name = row.name;
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, name, email_verified, role, onboarding)
       VALUES ($1, $2, $3, TRUE, 'admin', $4::jsonb)
       RETURNING id`,
      [email, row.passwordHash, name, JSON.stringify(row.onboarding)],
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
