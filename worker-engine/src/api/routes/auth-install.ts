/**
 * POST /auth/install — the first-run owner account (public, behind the setup code).
 *
 * Body `{setup_code, name, email, password}`. Order matters: an installed
 * Studio answers 409 before reading anything; a wrong, reused or missing code
 * answers 403 before any field is validated or any row is written; the code is
 * burned only after the first admin exists, so a typo in the email does not
 * cost the owner a restart. No email is sent, so a Studio without a mail
 * sender can still be set up. The shared pre-auth limit (60 mutations per
 * minute per IP, `api/server.ts`) applies like to every public POST.
 */

import { readSensitiveJsonBody } from "@/api/utils.ts";
import { createFirstAdmin, InstallDoneError } from "@/auth/first-admin.ts";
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
    const { userId } = await createFirstAdmin(deps.pool, {
      name: typeof body.name === "string" ? body.name : "",
      email: typeof body.email === "string" ? body.email : "",
      password: typeof body.password === "string" ? body.password : "",
    });
    await installState.markInstalled();
    return deps.issueSession(req, userId);
  };
}
