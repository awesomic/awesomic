/**
 * The one seam between the sealed keychain policy push and the in-app browser:
 * before a turn start pushes the project's sealed hosts onto its VM, running
 * browsers that do not block every one of them yet are saved and restarted
 * (`BrowserRuntime.blockSealedHosts`). Bound once at worker boot; unbound
 * (no browser on this worker) it does nothing. It throws when a running
 * browser could not be confirmed to block them: the push must not happen.
 */
import type { BrowserRuntime } from "./service.ts";

let runtime: Pick<BrowserRuntime, "blockSealedHosts"> | null = null;

export function bindBrowserSealedHosts(bound: Pick<BrowserRuntime, "blockSealedHosts"> | null): void {
  runtime = bound;
}

/** Throws when a running browser could not be confirmed to block every sealed host. */
export function blockSealedHostsInBrowsers(projectId: string, sealedHosts: readonly string[]): Promise<void> {
  return runtime ? runtime.blockSealedHosts(projectId, sealedHosts) : Promise.resolve();
}
