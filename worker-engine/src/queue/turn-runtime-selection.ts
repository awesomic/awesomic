import type { PgPool } from "@/db/pool.ts";
import type { ProviderAuthSource } from "@/integrations/provider-subscription-contract.ts";
import { type ProjectRuntimeTarget, readProjectRuntimeTarget } from "@/projects/project-runtime-target.ts";
import {
  RUNTIME_BROKERED_PROVISIONING_REQUIRED_ERROR,
  RUNTIME_FILESYSTEM_POLICY_AUTHORITY_REQUIRED_ERROR,
  RUNTIME_SESSION_TOKEN_ISOLATION_REQUIRED_ERROR,
  runnerSupportsFilesystemPolicyAuthority,
  runnerSupportsSessionTokenIsolation,
} from "@/runtime/runner-bootstrap.ts";
import {
  describeUnusableDigitalOceanRuntime,
  type RunnerUnavailableSelection,
  type RuntimeBackendSelection,
  runnerUnavailableMessage,
  selectRuntimeBackendKind,
} from "@/runtime/runtime-backend-selection.ts";
import type { ActiveProjectAttachment, RuntimeServerRow, RuntimeServerStore } from "@/runtime/runtime-server-store.ts";
import { isRunnerRuntimeProvider, type RuntimeBackendKind } from "@/runtime/runtime-wire.ts";

export interface TurnRuntimeSelection {
  activeRuntime: ActiveProjectAttachment | null;
  projectTarget: ProjectRuntimeTarget;
  runnerUnavailable: RunnerUnavailableSelection | null;
  runtimeBackendKind: RuntimeBackendKind;
}

/**
 * Carry a selection result into the worker: a runner-unavailable result rides
 * as the internal host-shaped stand-in only until the pre-turn refusal
 * settles it, so it can never acquire a fallback runtime.
 */
export function carryRuntimeSelection(
  selected: RuntimeBackendSelection,
): Pick<TurnRuntimeSelection, "runnerUnavailable" | "runtimeBackendKind"> {
  return {
    runnerUnavailable: typeof selected === "string" ? null : selected,
    runtimeBackendKind: typeof selected === "string" ? selected : "host",
  };
}

/** Resolve both independent runtime inputs together before selecting the turn backend. */
export async function resolveTurnRuntimeSelection(input: {
  runtimeServerStore?: Pick<RuntimeServerStore, "getActiveProjectAttachmentWithServer">;
  pool?: Pick<PgPool, "query">;
  projectId: string | null;
  useVercelSandbox: boolean;
}): Promise<TurnRuntimeSelection> {
  const activeRuntimePromise =
    input.runtimeServerStore && input.projectId
      ? input.runtimeServerStore.getActiveProjectAttachmentWithServer(input.projectId)
      : Promise.resolve(null);
  void activeRuntimePromise.catch(() => undefined);
  const projectTargetPromise =
    input.pool && input.projectId
      ? readProjectRuntimeTarget(input.pool, input.projectId)
      : Promise.resolve("vercel" as const);
  void projectTargetPromise.catch(() => undefined);
  const [activeRuntime, projectTarget] = await Promise.all([activeRuntimePromise, projectTargetPromise]);
  const selected = selectRuntimeBackendKind({
    activeAttachment: activeRuntime,
    useVercelSandbox: input.useVercelSandbox,
    projectTarget,
  });
  return { activeRuntime, projectTarget, ...carryRuntimeSelection(selected) };
}

/**
 * Preserve the worker's ordered runtime refusal precedence in one pure helper:
 * runner unavailable, DigitalOcean unusable, brokered provisioning,
 * session-token isolation, then filesystem-policy authority.
 */
export function resolvePreTurnRuntimeRefusal(input: {
  runnerUnavailable: RunnerUnavailableSelection | null;
  runtimeBackendKind: RuntimeBackendKind;
  activeRuntime: ActiveProjectAttachment | null;
  projectRuntimeServer: RuntimeServerRow | null;
  providerAuthSource: ProviderAuthSource | null;
  brokeredProvisioningRequired: boolean;
}): Error | null {
  if (input.runnerUnavailable) return new Error(runnerUnavailableMessage(input.runnerUnavailable.reason));

  const server = input.activeRuntime?.server ?? input.projectRuntimeServer;
  const unusableRuntime = describeUnusableDigitalOceanRuntime(server);
  if (
    input.runtimeBackendKind !== "digitalocean" &&
    unusableRuntime &&
    (input.runtimeBackendKind === "host" || input.providerAuthSource === "user_subscription")
  ) {
    return new Error(unusableRuntime);
  }
  if (input.brokeredProvisioningRequired) {
    return new Error(RUNTIME_BROKERED_PROVISIONING_REQUIRED_ERROR);
  }
  if (
    isRunnerRuntimeProvider(input.runtimeBackendKind) &&
    input.activeRuntime &&
    !runnerSupportsSessionTokenIsolation(input.activeRuntime.server.bootstrap_version)
  ) {
    return new Error(RUNTIME_SESSION_TOKEN_ISOLATION_REQUIRED_ERROR);
  }
  if (
    isRunnerRuntimeProvider(input.runtimeBackendKind) &&
    input.activeRuntime &&
    !runnerSupportsFilesystemPolicyAuthority(
      input.activeRuntime.server.bootstrap_version,
      input.activeRuntime.server.runner_version,
    )
  ) {
    return new Error(RUNTIME_FILESYSTEM_POLICY_AUTHORITY_REQUIRED_ERROR);
  }
  return null;
}
