import { createAccountDeletionComposition } from "./account-deletion-composition.ts";
import { startApiRetentionService } from "./retention-service.ts";
import type { ServerDeps } from "./server.ts";
import type { UserSseConnectionRegistry } from "./user-sse-connection-registry.ts";

/**
 * Background maintenance owned by an API process: the account-deletion routes
 * exist for every API role, but the deletion reconciler and the API
 * retention/file sweeps start only where agent turns run (`runsAgentTurns`,
 * default true). The broker-only runner hub passes false.
 */
export function createServerBackgroundMaintenance(deps: ServerDeps, userSseConnections?: UserSseConnectionRegistry) {
  const runsAgentTurns = deps.runsAgentTurns ?? true;
  const accountDeletion = createAccountDeletionComposition({
    ...deps,
    userSseConnections,
    startReconciler: runsAgentTurns,
  });
  const retentionService = runsAgentTurns ? startApiRetentionService(deps.pool) : null;
  return {
    accountDeletion,
    retentionService,
    /** Stops the reconciler and the sweeps in the order the server always did. */
    stop(): void {
      accountDeletion.stop();
      if (retentionService) retentionService.stop();
    },
  };
}
