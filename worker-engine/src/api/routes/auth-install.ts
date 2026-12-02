/**
 * POST /auth/install — the first-run owner account (public, behind the setup code).
 *
 * Body `{setup_code}` alone creates the owner from the link only: named "Owner",
 * a placeholder email (`owner@<instance-id>.invalid`), no password, welcome
 * skipped; they add a real email and password later (`POST /auth/me/credentials`).
 * Body `{setup_code, name, email, password}` (the form) keeps working: any of the
 * three present selects it. Order matters: an installed
 * Studio answers 409 before reading anything; a wrong, reused or missing code
 * answers 403 before any field is validated or any row is written; the code is
 * burned only after the first admin exists, so a typo in the email does not
 * cost the owner a restart. No email is sent, so a Studio without a mail
 * sender can still be set up. The shared pre-auth limit (60 mutations per
 * minute per IP, `api/server.ts`) applies like to every public POST.
 */

import { readSensitiveJsonBody } from "@/api/utils.ts";
import { createFirstAdmin, type FirstAdminInput, InstallDoneError, SETUP_LINK_OWNER } from "@/auth/first-admin.ts";
import type { InstallState } from "@/auth/setup-code.ts";
import type { PgPool } from "@/db/pool.ts";
import { WorkerError } from "@/shared/errors.ts";

export class SetupCodeInvalidError extends WorkerError {
  constructor() {
    super("This setup link is no longer valid — run `./awesomic setup` for a new one", "SETUP_CODE_INVALID", 403);
    this.name = "SetupCodeInvalidError";
  }
}

export class InstallRequiredError extends WorkerError {
  constructor() {
    super("This Studio is being set up — ask the owner for the setup link", "INSTALL_REQUIRED", 409);
    this.name = "InstallRequiredError";
  }
}

/** Sign-up stays closed until the owner exists, so no stranger gets the first account. */
export async function assertInstalled(installState: InstallState | undefined): Promise<void> {
  if (await installState?.isRequired()) throw new InstallRequiredError();
}

const OWNER_DETAIL_FIELDS = ["name", "email", "password"] as const;

/** The setup code alone claims the Studio for an "Owner"; any owner detail selects the form's full body. */
export function parseInstallOwner(body: Record<string, unknown>): FirstAdminInput {
  if (OWNER_DETAIL_FIELDS.every((field) => body[field] === undefined)) return SETUP_LINK_OWNER;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  return { name: text(body.name), email: text(body.email), password: text(body.password) };
}

export function createInstallHandler(deps: {
  pool: PgPool;
  installState: InstallState | undefined;
  issueSession: (req: Request, userId: string) => Promise<Response>;
}) {
  return async function handleInstall(req: Request): Promise<Response> {
    const installState = deps.installState;
    if (!installState || !(await installState.isRequired())) throw new InstallDoneError();
    const body = await readSensitiveJsonBody(req);
    if (!(await installState.verifySetupCode(body.setup_code))) throw new SetupCodeInvalidError();
    const { userId } = await createFirstAdmin(deps.pool, parseInstallOwner(body));
    await installState.markInstalled();
    return deps.issueSession(req, userId);
  };
}
