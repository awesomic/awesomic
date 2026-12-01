// Not in the open-source edition. Private source: same path.
// Vercel Sandbox backend. The host edition never selects it; every entry point fails loudly if reached.
// Hand-written only because the private module exports three receipt functions by destructuring,
// which the stub generator cannot classify.
import { EditionUnavailableError } from "../../ee/edition-unavailable.ts";

export { vercelCredentials } from "./vercel-credentials.ts";

const BLOCK = "ee-cloud-runtime";
function unavailable(symbol: string): never {
  throw new EditionUnavailableError(BLOCK, symbol);
}

/** Largest project file a Vercel VM read returns (the private backend's 100 MiB ceiling). */
export const VERCEL_PROJECT_FILE_READ_MAX_BYTES = 100 * 1024 * 1024;

/** Thrown when a Vercel sandbox no longer runs. Never thrown here: no Vercel sandbox exists. */
export class VercelSandboxGoneError extends Error {
  constructor(readonly sandboxName: string) {
    super(`Vercel sandbox is gone: ${sandboxName}`);
    this.name = "VercelSandboxGoneError";
  }
}

export type VercelAppRuntimeReceiptInspection = any;

export class VercelAppRuntimeReceiptInvalidError extends Error {
  constructor(message = "VercelAppRuntimeReceiptInvalidError") {
    super(message);
    this.name = "VercelAppRuntimeReceiptInvalidError";
  }
}

export type VercelHandle = any;
export const VercelHandle: any = class VercelHandle {
  constructor(..._args: any[]) {
    unavailable("VercelHandle");
  }
};

export type VercelSandboxBackend = any;
export const VercelSandboxBackend: any = class VercelSandboxBackend {
  constructor(..._args: any[]) {
    unavailable("VercelSandboxBackend");
  }
};

export function isVercelAppCommandGoneError(_err: unknown): boolean {
  return unavailable("isVercelAppCommandGoneError");
}
export function mutateVercelProjectFileWorkspace(..._args: any[]): any {
  return unavailable("mutateVercelProjectFileWorkspace");
}
export function deleteExistingVercelSandboxByName(..._args: any[]): any {
  return unavailable("deleteExistingVercelSandboxByName");
}
export function probeVercelSandboxPresenceByName(..._args: any[]): any {
  return unavailable("probeVercelSandboxPresenceByName");
}
export function inspectAppRuntimeReceipt(..._args: any[]): any {
  return unavailable("inspectAppRuntimeReceipt");
}
export function listRunningAppRuntimeReceipts(..._args: any[]): any {
  return unavailable("listRunningAppRuntimeReceipts");
}
export function inspectVercelSnapshotStorage(..._args: any[]): any {
  return unavailable("inspectVercelSnapshotStorage");
}
export function attachRunningVercelChatSandbox(..._args: any[]): any {
  return unavailable("attachRunningVercelChatSandbox");
}
export function readRunningVercelProjectWorkspaceFile(..._args: any[]): any {
  return unavailable("readRunningVercelProjectWorkspaceFile");
}

/** Thrown only by the (absent) Vercel workspace reads; kept so core `instanceof` checks compile. */
export class VercelWorkspaceReadTimeoutError extends Error {
  constructor(step: string, cause: unknown) {
    super(`Project workspace file read timed out at: ${step}`, { cause });
    this.name = "VercelWorkspaceReadTimeoutError";
  }
}
