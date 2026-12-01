import type { AgentDevServerStatus } from "../api/agent-dev-server";
import { type FeatureFlagTeam, isFeatureEnabled } from "./feature-flags";

/**
 * The App rail and its manual mode selection remain a team rollout entitlement.
 * A direct App route is intentionally separate: it lets a turn that already
 * started an app retain its existing lifecycle panel when the rail is hidden.
 */
export function isAppRuntimeEnabled(team: FeatureFlagTeam | null | undefined): boolean {
  // The API case boundary recursively camel-cases JSONB object keys, so the
  // stored `app_runtime` flag arrives at the UI as `appRuntime`. Keep the raw
  // spelling too for direct fixtures and legacy payloads.
  return isFeatureEnabled(team, "app_runtime") || isFeatureEnabled(team, "appRuntime");
}

/**
 * The synthetic never-started status is also `stopped`. `startedAt` is the
 * server receipt assigned before the first startup phase, so it distinguishes
 * that default from a runtime that the turn actually started. Requiring the
 * current `running` state keeps hidden-route control inside that live keepalive.
 */
export function hasTurnStartedAppRuntime(status: Pick<AgentDevServerStatus, "startedAt" | "state">): boolean {
  return status.state === "running" && status.startedAt !== null;
}

/** Preserve a hidden direct route while status is pending or proves an existing runtime. */
export function resolveAppRuntimeRouteMode<T extends string>(
  mode: T,
  enabled: boolean,
  hasExistingRuntime: boolean | null,
): T {
  if (mode === "app" && !enabled && hasExistingRuntime === false) return "chat" as T;
  return mode;
}

/** Never mount lifecycle controls for a hidden, unverified direct App route. */
export function shouldRenderAppRuntimePanel(
  mode: string,
  enabled: boolean,
  hasExistingRuntime: boolean | null,
): boolean {
  return mode === "app" && (enabled || hasExistingRuntime === true);
}
