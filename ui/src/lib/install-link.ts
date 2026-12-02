import { ApiError } from "../api/client";

/**
 * The secret first-run links carry their code in the URL fragment, so no server log or
 * referrer ever sees it: `/install#code=…` claims a new Studio (setup link),
 * `/install#signin=…` signs its owner back in (`./awesomic open`).
 */
export type InstallLink = { kind: "setup"; code: string } | { kind: "signin"; code: string } | null;

export function readInstallLink(hash: string): InstallLink {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const signin = params.get("signin")?.trim();
  if (signin) return { kind: "signin", code: signin };
  const setup = params.get("code")?.trim();
  if (setup) return { kind: "setup", code: setup };
  return null;
}

/** What a failed claim or sign-in means for the person holding the link. */
export type InstallFailure =
  /** The Studio already has its owner: open it with `./awesomic open` or sign in. */
  | "already_set_up"
  /** The setup link was used or replaced. */
  | "setup_expired"
  /** The one-time sign-in link timed out or was used. */
  | "signin_expired"
  /** Anything else (network, a busy server): the same link may work on a retry. */
  | "retry";

export function installFailure(error: unknown): InstallFailure {
  const code =
    error instanceof ApiError && error.body && typeof error.body === "object"
      ? (error.body as { code?: unknown }).code
      : null;
  if (code === "INSTALL_DONE") return "already_set_up";
  if (code === "SETUP_CODE_INVALID") return "setup_expired";
  if (code === "SIGNIN_CODE_INVALID") return "signin_expired";
  return "retry";
}

/** The command that opens (or re-opens) a self-hosted Studio, signed in, from its server. */
export const AWESOMIC_OPEN_COMMAND = "./awesomic open";
