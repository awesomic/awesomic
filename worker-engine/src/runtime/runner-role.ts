// Not in the open-source edition. Private source: same path.
import { RuntimeRunnerTunnelBroker } from "./runner-tunnel.ts";
import { createWorkerRunnerTransport } from "./worker-runner-transport.ts";

const RUNNER_HUB_UNAVAILABLE = "Runner hub is not available in the open-source edition";

// biome-ignore lint/suspicious/noExplicitAny: The public stub intentionally erases hidden dependency types.
export function runsAgentTurns(config: any): boolean {
  return config.runnerHubInternalPort === null;
}

// biome-ignore lint/suspicious/noExplicitAny: The public stub intentionally erases hidden dependency types.
export function createRuntimeRunnerRole(input: any): any {
  if (input.hubUrl || input.hubInternalPort !== null) {
    throw new Error(RUNNER_HUB_UNAVAILABLE);
  }

  const broker = new RuntimeRunnerTunnelBroker();
  return {
    transport: createWorkerRunnerTransport({ pool: input.pool, broker, tokenStore: input.tokenStore }),
    previewTunnel: broker,
    tunnelBroker: broker,
    startHubListener: () => undefined,
    stopHubListener: async () => undefined,
  };
}

export type RuntimeRunnerRole = ReturnType<typeof createRuntimeRunnerRole>;
