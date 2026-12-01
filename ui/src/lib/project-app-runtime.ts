import type { RuntimeServer } from "@/api/runtime-servers";

export function hasActiveProjectRuntimeServer(servers: readonly Pick<RuntimeServer, "status">[]): boolean {
  return servers.some((server) => server.status === "active");
}
