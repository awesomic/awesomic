// Not in the open-source edition. Private source: same path.
// The runner tunnel serves DigitalOcean servers only. Boot still constructs it; any use fails loudly.
import { EditionUnavailableError } from "../ee/edition-unavailable.ts";

function unavailable(symbol: string): never {
  throw new EditionUnavailableError("ee-cloud-runtime", symbol);
}

/** The runner-lane hooks core wires at boot; nothing in this edition ever calls them. */
export interface RuntimeRunnerTunnelBrokerOptions {
  wakeServer?: (serverId: string) => Promise<void>;
  recordActivity?: (serverId: string, at: Date) => Promise<void>;
}

export class RuntimeRunnerTunnelBroker {
  [key: string]: any;
}

export function createRunnerTunnelTransport(
  _broker: RuntimeRunnerTunnelBroker,
  _verifyToken: (token: string, method: string, params: Record<string, any>, serverId: string) => Promise<unknown>,
): any {
  return {
    fetch: (..._fetchArgs: unknown[]) => unavailable("RunnerRpcTransport.fetch"),
  };
}

export function serverIdFromRunnerTunnelUrl(..._args: unknown[]): any {
  return unavailable("serverIdFromRunnerTunnelUrl");
}

export function runnerTunnelUrl(..._args: unknown[]): any {
  return unavailable("runnerTunnelUrl");
}
