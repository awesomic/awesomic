const DEFAULT_RUNTIME_MAX_SERVERS = 5;

export function runtimeServerUsageLabel(activeOrPending: number, maxServers: number | undefined): string {
  return `${activeOrPending}/${maxServers ?? DEFAULT_RUNTIME_MAX_SERVERS}`;
}
