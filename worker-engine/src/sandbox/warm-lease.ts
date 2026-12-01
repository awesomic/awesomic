// Not in the open-source edition. Private source: same path.
// Warm Vercel sandbox leases are not here; the shutdown names stay because core compares against them.
import { EditionUnavailableError } from "../ee/edition-unavailable.ts";

/** The manager as core calls it (method shapes only, for the callbacks core passes in). */
export interface SandboxWarmLeaseManager {
  checkout(input: {
    acquire(ownership?: { isRuntimeSessionOwned(runtimeSessionId: string): boolean }): Promise<any>;
    probeRetainedPresence?(input: { sandboxName: string; expectedOwner: any; signal?: AbortSignal }): Promise<any>;
    [key: string]: any;
  }): Promise<any>;
  quarantine(checkout: any, options?: any): Promise<any>;
  finish(checkout: any, facts: any, options?: any): Promise<any>;
  shutdown(options?: any): Promise<void>;
  finishDeferredSettlement(...args: any[]): Promise<any>;
  [key: string]: any;
}
export type WarmLeaseCheckout = any;
export type WarmLeaseStopUsage = any;
export type WarmLeaseTurnUsage = any;

export const WARM_LEASE_SHUTDOWN_DISPOSITIONS = {
  Stop: "stop",
  Destroy: "destroy",
} as const;

function unavailable(symbol: string): never {
  throw new EditionUnavailableError("ee-cloud-runtime", `SandboxWarmLeaseManager.${symbol}`);
}

/** Built by the worker at boot and shut down on stop; with no Vercel sandboxes there is nothing to lease. */
export function createSandboxWarmLeaseManager(
  _options: {
    onStopError?: (input: { taskId: string; error: unknown }) => void;
    onStopped?: (taskId: string) => void;
    [key: string]: any;
  } = {},
): SandboxWarmLeaseManager {
  return {
    assertSessionAvailable: (_input: unknown): void => {},
    reapExpired: async (): Promise<void> => {},
    shutdown: async (_options?: unknown): Promise<void> => {},
    checkout: (..._args: any[]) => unavailable("checkout"),
    finish: async (..._args: any[]) => unavailable("finish"),
    replaceVanished: async (..._args: any[]) => unavailable("replaceVanished"),
    quarantine: async (..._args: any[]) => unavailable("quarantine"),
    finishDeferredSettlement: async (..._args: any[]) => unavailable("finishDeferredSettlement"),
  };
}

/** Thrown by the (absent) warm-lease manager; kept so core `instanceof` checks compile and stay honest. */
export class SandboxLeaseBusyError extends Error {
  constructor(sessionId: string) {
    super(`Sandbox lease for session ${sessionId} is already active`);
    this.name = "SandboxLeaseBusyError";
  }
}
