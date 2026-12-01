import type { PgPool } from "@/db/pool.ts";
import type { ProviderAuthSource } from "@/integrations/provider-subscription-contract.ts";
import { PROJECT_RUNTIME_TARGET_CLOUD_RUNNER } from "@/projects/project-runtime-target.ts";
import {
  carryRuntimeSelection,
  resolvePreTurnRuntimeRefusal,
  resolveTurnRuntimeSelection,
  type TurnRuntimeSelection,
} from "@/queue/turn-runtime-selection.ts";
import {
  CLOUD_RUNNER_RETIREMENT_REFUSAL_MESSAGE,
  refuseCloudRunnerRetirementPending,
} from "@/runtime/provider-auth-runtime-retirement.ts";
import { runnerSupportsBrokeredProvisioning } from "@/runtime/runner-bootstrap.ts";
import { selectRuntimeBackendKind } from "@/runtime/runtime-backend-selection.ts";
import type { RuntimeServerStore } from "@/runtime/runtime-server-store.ts";
import type { RuntimeTokenStore } from "@/runtime/runtime-token-store.ts";
import { isRunnerRuntimeProvider, RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { createCloudRunnerClient } from "@/sandbox/cloud-runner/client.ts";
import { ensureCloudRunnerProjectRuntime } from "@/sandbox/cloud-runner/project-runtime.ts";
import type { RunnerRpcTransport } from "@/sandbox/digitalocean/runner-rpc.ts";
import { provisionsCloudRunnerProjectRunners, type WorkerConfig } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("project-runtime-provisioning");

/** The worker's turn runtime selection plus the first-turn VM creation outcome. */
export interface ProjectRuntimeAdmission extends TurnRuntimeSelection {
  refusalMessage: string | null;
}

/** Turn a provisioning result into the worker's ordered, fail-closed runtime refusal. */
export async function resolveProjectRuntimeAdmissionRefusal(input: {
  admission: ProjectRuntimeAdmission;
  runtimeServerStore?: Pick<RuntimeServerStore, "getProjectRuntimeServer">;
  projectId: string | null;
  providerAuthSource: ProviderAuthSource | null;
  brokeredProvisioningRequired: boolean;
}): Promise<Error | null> {
  if (input.admission.refusalMessage) return new Error(input.admission.refusalMessage);
  // Read a committed-but-unusable server before any paid compaction.
  const projectRuntimeServer =
    input.runtimeServerStore && input.projectId && !input.admission.activeRuntime
      ? await input.runtimeServerStore.getProjectRuntimeServer(input.projectId)
      : null;
  const server = input.admission.activeRuntime?.server ?? projectRuntimeServer;
  if (server && refuseCloudRunnerRetirementPending(server)) {
    return new Error(CLOUD_RUNNER_RETIREMENT_REFUSAL_MESSAGE);
  }
  return resolvePreTurnRuntimeRefusal({
    runnerUnavailable: input.admission.runnerUnavailable,
    runtimeBackendKind: input.admission.runtimeBackendKind,
    activeRuntime: input.admission.activeRuntime,
    projectRuntimeServer,
    providerAuthSource: input.providerAuthSource,
    brokeredProvisioningRequired: input.brokeredProvisioningRequired,
  });
}

/** Re-read the selected runner after both turn locks are held, before credentials or provider work can start. */
export async function resolveLockedProjectRuntimeRefusal(
  admission: ProjectRuntimeAdmission,
  runtimeServerStore?: Partial<Pick<RuntimeServerStore, "getServer">>,
): Promise<Error | null> {
  // A Vercel turn may carry a paused DigitalOcean attachment without selecting it.
  // Only the cloud runner needs the attachment fallback to close a lock-waiter marker race.
  const activeServer = admission.activeRuntime?.server;
  const serverId =
    projectRuntimeServerId(admission) ??
    (activeServer?.provider === RUNTIME_PROVIDER_CLOUD_RUNNER ? activeServer.id : null);
  if (!serverId || !runtimeServerStore?.getServer) return null;
  const server = await runtimeServerStore.getServer(serverId);
  if (server && refuseCloudRunnerRetirementPending(server)) {
    return new Error(CLOUD_RUNNER_RETIREMENT_REFUSAL_MESSAGE);
  }
  if (server?.status === "active") return null;
  return new Error("This project's computer is no longer active, so this turn did not start. Try again in a minute.");
}

/** Return the attached runner id carried by this admission, if it selected one. */
export function projectRuntimeServerId(admission: ProjectRuntimeAdmission): string | null {
  return isRunnerRuntimeProvider(admission.runtimeBackendKind) ? (admission.activeRuntime?.server.id ?? null) : null;
}

/** Whether this project runtime is too old to receive workspace provisioning through the runner. */
export function projectRuntimeRequiresBrokeredProvisioning(
  admission: ProjectRuntimeAdmission,
  workspaceModelEnabled: boolean,
): boolean {
  return (
    workspaceModelEnabled &&
    isRunnerRuntimeProvider(admission.runtimeBackendKind) &&
    !runnerSupportsBrokeredProvisioning(
      admission.activeRuntime?.server.bootstrap_version,
      admission.activeRuntime?.server.runner_version,
    )
  );
}

/** Resolve the runtime and create a new cloud runner project's computer before provider admission. */
export async function provisionProjectRuntime(input: {
  pool?: PgPool;
  projectId: string | null;
  config: Partial<WorkerConfig>;
  useVercelSandbox: boolean;
  runtimeServerStore?: Pick<RuntimeServerStore, "getActiveProjectAttachmentWithServer"> &
    Partial<Pick<RuntimeServerStore, "getProjectRuntimeServer">>;
  runtimeTokenStore?: RuntimeTokenStore;
  runtimeRunnerTransport?: RunnerRpcTransport;
}): Promise<ProjectRuntimeAdmission> {
  const initial = await resolveTurnRuntimeSelection({
    runtimeServerStore: input.runtimeServerStore,
    pool: input.pool,
    projectId: input.projectId,
    useVercelSandbox: input.useVercelSandbox,
  });
  if (!input.pool || !input.projectId) return { ...initial, refusalMessage: null };
  const pool = input.pool;
  const projectId = input.projectId;
  let { activeRuntime } = initial;
  const { projectTarget } = initial;
  let refusalMessage: string | null = null;
  let retirementCandidate = activeRuntime?.server ?? null;
  if (
    !activeRuntime &&
    projectTarget === PROJECT_RUNTIME_TARGET_CLOUD_RUNNER &&
    input.runtimeServerStore?.getProjectRuntimeServer
  ) {
    // After a failed credential cleanup the attachment is hidden (its materialization belongs to a
    // finished session), so the marked server is only reachable as the project's committed server.
    // Refuse here, before any create or attach wait, or every message would wait the attach deadline.
    retirementCandidate = await input.runtimeServerStore.getProjectRuntimeServer(projectId);
  }
  if (retirementCandidate && refuseCloudRunnerRetirementPending(retirementCandidate)) {
    refusalMessage = CLOUD_RUNNER_RETIREMENT_REFUSAL_MESSAGE;
  }

  if (
    !refusalMessage &&
    projectTarget === PROJECT_RUNTIME_TARGET_CLOUD_RUNNER &&
    input.runtimeServerStore &&
    input.runtimeTokenStore &&
    provisionsCloudRunnerProjectRunners(input.config)
  ) {
    const client = createCloudRunnerClient({
      apiKey: input.config.cloudRunnerApiKey as string,
      controlPlaneTagValue: input.config.cloudRunnerControlPlaneTag?.value as string,
    });
    const outcome = await ensureCloudRunnerProjectRuntime(
      {
        pool,
        client,
        tokens: input.runtimeTokenStore,
        template: input.config.cloudRunnerTemplate?.ref as string,
        controlPlaneUrl: input.config.runtimeControlPlaneUrl as string,
        runnerTransport: input.runtimeRunnerTransport,
        loadAttachment: (projectId: string) =>
          input.runtimeServerStore?.getActiveProjectAttachmentWithServer(projectId) ?? Promise.resolve(null),
      },
      projectId,
    );
    if (outcome.outcome === "ready") activeRuntime = outcome.attachment;
    else {
      refusalMessage = outcome.message;
      const fields = { project_id: projectId, reason: outcome.reason };
      if (outcome.outcome === "permanent")
        log.error(`${RUNTIME_PROVIDER_CLOUD_RUNNER} project runtime provisioning failed permanently`, fields);
      else log.warn(`${RUNTIME_PROVIDER_CLOUD_RUNNER} project runtime provisioning is not ready`, fields);
    }
  }

  return {
    activeRuntime,
    projectTarget,
    ...carryRuntimeSelection(
      selectRuntimeBackendKind({
        activeAttachment: activeRuntime,
        useVercelSandbox: input.useVercelSandbox,
        projectTarget,
      }),
    ),
    refusalMessage,
  };
}
