// Not in the open-source edition. Private source: same path.
// Paid runtime servers are not in this edition: the store reads as empty tables (every project runs
// on this machine) and any write that needs a server fails loudly.
import { EditionUnavailableError } from "../ee/edition-unavailable.ts";

export const RUNNER_LAST_ACTIVITY_AT_KEY = "runner_last_activity_at";

/** The store's method names as core calls them; only the operation lock keeps a result type. */
export interface RuntimeServerStore {
  withDevServerOperationLock<T>(
    projectId: string,
    operation: () => Promise<T>,
  ): Promise<{ outcome: "completed"; value: T } | { outcome: "busy" }>;
  createQuotedServer(...args: any[]): Promise<any>;
  getServer(...args: any[]): Promise<any>;
  listServersByTeam(...args: any[]): Promise<any>;
  listAllServers(...args: any[]): Promise<any>;
  updateServer(...args: any[]): Promise<any>;
  transitionStatus(...args: any[]): Promise<any>;
  activatePaidCheckout(...args: any[]): Promise<any>;
  countActiveOrPendingByTeam(...args: any[]): Promise<any>;
  countCommittedServersForProject(...args: any[]): Promise<any>;
  findByStripeSubscriptionId(...args: any[]): Promise<any>;
  findByCheckoutSessionId(...args: any[]): Promise<any>;
  listStaleOpenCheckouts(...args: any[]): Promise<any>;
  closeAbandonedCheckout(...args: any[]): Promise<any>;
  recordRunnerHeartbeat(...args: any[]): Promise<any>;
  recordRunnerActivity(serverId: string, at: Date): Promise<void>;
  attachServerToProject(...args: any[]): Promise<any>;
  detachServer(...args: any[]): Promise<any>;
  claimDevServerLease(...args: any[]): Promise<any>;
  releaseDevServerLease(...args: any[]): Promise<any>;
  updateActiveAttachment(...args: any[]): Promise<any>;
  clearDevServerState(...args: any[]): Promise<any>;
  getActiveProjectAttachmentWithServer(...args: any[]): Promise<any>;
  getActiveAttachmentForServer(...args: any[]): Promise<any>;
  getProjectRuntimeServer(...args: any[]): Promise<any>;
  claimProviderAuthRetirementTargets(...args: any[]): Promise<any>;
  claimProvisionTargets(...args: any[]): Promise<any>;
  listLiveServerIds(...args: any[]): Promise<any>;
  listLiveServers(...args: any[]): Promise<any>;
  expireStaleHealthyServers(...args: any[]): Promise<any>;
}
export type RuntimeServerRow = any;
export type ActiveProjectAttachment = any;

function writeUnavailable(symbol: string) {
  return async (..._args: unknown[]): Promise<never> => {
    throw new EditionUnavailableError("ee-cloud-runtime", `RuntimeServerStore.${symbol}`);
  };
}

export function createRuntimeServerStore(..._args: unknown[]): RuntimeServerStore {
  const none = async (..._args: unknown[]) => null;
  const empty = async (..._args: unknown[]) => [];
  const zero = async (..._args: unknown[]) => 0;
  return {
    getServer: none,
    getActiveProjectAttachmentWithServer: none,
    getActiveAttachmentForServer: none,
    getProjectRuntimeServer: none,
    findByStripeSubscriptionId: none,
    findByCheckoutSessionId: none,
    updateServer: none,
    transitionStatus: none,
    listServersByTeam: empty,
    listAllServers: empty,
    listStaleOpenCheckouts: empty,
    listLiveServerIds: empty,
    listLiveServers: empty,
    claimProviderAuthRetirementTargets: empty,
    claimProvisionTargets: empty,
    countActiveOrPendingByTeam: zero,
    countCommittedServersForProject: zero,
    expireStaleHealthyServers: zero,
    async withDevServerOperationLock<T>(_projectId: string, operation: () => Promise<T>) {
      return { outcome: "completed" as const, value: await operation() };
    },
    createQuotedServer: writeUnavailable("createQuotedServer"),
    activatePaidCheckout: writeUnavailable("activatePaidCheckout"),
    closeAbandonedCheckout: writeUnavailable("closeAbandonedCheckout"),
    recordRunnerHeartbeat: writeUnavailable("recordRunnerHeartbeat"),
    recordRunnerActivity: writeUnavailable("recordRunnerActivity"),
    attachServerToProject: writeUnavailable("attachServerToProject"),
    detachServer: writeUnavailable("detachServer"),
    claimDevServerLease: writeUnavailable("claimDevServerLease"),
    releaseDevServerLease: writeUnavailable("releaseDevServerLease"),
    updateActiveAttachment: writeUnavailable("updateActiveAttachment"),
    clearDevServerState: writeUnavailable("clearDevServerState"),
  };
}
