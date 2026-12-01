// Not in the open-source edition. Private source: same path.
import { createRuntimeRunnerRole } from "../../runtime/runner-role.ts";
import { CLOUD_RUNNER_NAME } from "./cloud-runner-identity.ts";

// biome-ignore lint/suspicious/noExplicitAny: The public stub intentionally erases hidden dependency types.
export function createCloudRunnerLaneBoot(input: any) {
  const role = createRuntimeRunnerRole({
    hubUrl: input.config.runnerHubUrl,
    hubInternalPort: input.config.runnerHubInternalPort,
    pool: input.pool,
    tokenStore: input.tokenStore,
  });
  const lane = {
    broker: role.tunnelBroker,
    transport: role.transport,
    retireServer: async () => null,
    retireProjectRunners: async (_projectId: string) => false,
    retireProjectRunnerForMove: async () => {
      throw new Error(`${CLOUD_RUNNER_NAME} is not available in the open-source edition`);
    },
    ensureProjectRuntime: async () => ({
      outcome: "permanent" as const,
      reason: "provider_unavailable" as const,
      message: `${CLOUD_RUNNER_NAME} is not available in the open-source edition`,
    }),
    isConfigured: () => false,
    wakeProjectRuntime: (_projectId: string) => undefined,
    wakeServer: async () => undefined,
    runTick: async () => undefined,
    start() {},
    async restoreSleepFences() {},
    stop() {},
  };
  return { role, lane };
}
