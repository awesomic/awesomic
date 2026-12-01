import type { AgentDevServerStatus } from "@/api/agent-dev-server";

export type AppRuntimePresentationState = "detecting" | "setting_up" | "running" | "failed" | "stopped" | "unavailable";

/**
 * Pure panel projection. Transport/loading is deliberately distinct from a
 * stopped VM. A status fetch that never succeeds (control plane unreachable,
 * runtime not provisioned for this session) must resolve to an honest
 * `unavailable` outcome instead of an eternal `detecting` spinner — the Start
 * action stays disabled either way, but only `unavailable` tells the user why.
 */
export function appRuntimePresentationState(
  status: AgentDevServerStatus | null,
  _loading: boolean,
  hasError = false,
): AppRuntimePresentationState {
  if (!status) return hasError ? "unavailable" : "detecting";
  if (status.state === "running") return "running";
  if (status.state === "exited") return "failed";
  if (status.phaseResults.some((phase) => phase.state === "running")) return "setting_up";
  return "stopped";
}

/** One REST refetch per mounted session/revision pair; SSE is the invalidator. */
export function shouldRefetchAppRuntimeStatus(
  lastScope: string | null,
  sessionId: string | null,
  liveStatusRevision: number,
): string | null {
  if (!sessionId) return null;
  const scope = `${sessionId}:${liveStatusRevision}`;
  return scope === lastScope ? null : scope;
}
