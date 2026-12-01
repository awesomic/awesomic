// Not in the open-source edition. Private source: same path.
import { createRunnerTunnelTransport } from "./runner-tunnel.ts";

// biome-ignore lint/suspicious/noExplicitAny: The public stub intentionally erases hidden dependency types.
export function createWorkerRunnerTransport({ broker }: any): any {
  return createRunnerTunnelTransport(broker, async () => ({ ok: false, reason: "not_found" }));
}

// biome-ignore lint/suspicious/noExplicitAny: The public stub intentionally erases hidden dependency types.
export function createWorkerRunnerTokenVerifier(_input: any): any {
  return async () => ({ ok: false, reason: "not_found" });
}
