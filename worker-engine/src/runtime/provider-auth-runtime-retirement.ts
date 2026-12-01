import type { PgPool } from "@/db/pool.ts";
import type { ProviderAuthContainmentRelease } from "@/queue/provider-auth-containment.ts";
import type { CloudRunnerRetireOptions, CloudRunnerRetireResult } from "@/sandbox/cloud-runner/retire-guards.ts";
import type { CloudRunnerServerRetirer } from "@/sandbox/cloud-runner/runner-lane-composition.ts";
import { createLogger, formatErrorChain } from "@/shared/logger.ts";
import type { ProvisioningWorker } from "./provisioning-worker.ts";
import type { RuntimeServerStore } from "./runtime-server-store.ts";
import { CLOUD_RUNNER_NAME, RUNTIME_PROVIDER_CLOUD_RUNNER, RUNTIME_PROVIDER_DIGITALOCEAN } from "./runtime-wire.ts";

const log = createLogger("provider-auth-runtime-retirement");

/** Server metadata flag: the runner VM was never provisioned, so retirement has nothing to delete at the provider. Lives here (core) beside the other cloud runner metadata keys because core project moves read it; the hidden runner lane imports it. */
export const CLOUD_RUNNER_NEVER_PROVISIONED_METADATA_KEY =
  `${RUNTIME_PROVIDER_CLOUD_RUNNER}_never_provisioned` as const;
export const CLOUD_RUNNER_FINAL_PULL_METADATA_KEY = `${RUNTIME_PROVIDER_CLOUD_RUNNER}_final_pull` as const;
export const CLOUD_RUNNER_SLEEPING_AT_KEY = `${RUNTIME_PROVIDER_CLOUD_RUNNER}_sleeping_at` as const;
export const CLOUD_RUNNER_SLEEP_PENDING_AT_KEY = `${RUNTIME_PROVIDER_CLOUD_RUNNER}_sleep_pending_at` as const;
export const CLOUD_RUNNER_RETIRE_REQUESTED_AT_KEY = `${RUNTIME_PROVIDER_CLOUD_RUNNER}_retire_requested_at` as const;
export const CLOUD_RUNNER_RETIRE_REASON_KEY = `${RUNTIME_PROVIDER_CLOUD_RUNNER}_retire_reason` as const;
export const CLOUD_RUNNER_PROVIDER_AUTH_RETIRE_REASON = "provider_auth_cleanup_failed";
export const CLOUD_RUNNER_RETIREMENT_REFUSAL_MESSAGE = "This project's computer is being replaced. Try again later.";

/**
 * SQL proof that a cloud runner runtime row has no runner or project attachment and carries the
 * never-provisioned marker written by the hosted runner's reserved-server provisioning after provider cleanup.
 */
export function cloudRunnerProvenEmptyRowSql(alias: string, keyParam: string): string {
  return `(${alias}.runner_url IS NULL AND COALESCE(${alias}.provider_metadata ->> ${keyParam}, '') = 'true' AND NOT EXISTS (SELECT 1 FROM runtime_server_project_attachments a WHERE a.runtime_server_id = ${alias}.id))`;
}

export function isCloudRunnerRetirementRequested(server: {
  provider_metadata?: Record<string, unknown> | null;
}): boolean {
  return typeof server.provider_metadata?.[CLOUD_RUNNER_RETIRE_REQUESTED_AT_KEY] === "string";
}

/**
 * Cloud runner retirement intent is a closed fence: a marked server cannot accept more work. A server that
 * is merely not active (still provisioning, deleting, deleted) keeps its own honest status copy at the
 * call sites; it is not "being replaced".
 */
export function refuseCloudRunnerRetirementPending(server: {
  provider: string;
  provider_metadata?: Record<string, unknown> | null;
}): boolean {
  return server.provider === RUNTIME_PROVIDER_CLOUD_RUNNER && isCloudRunnerRetirementRequested(server);
}

/** Persist the shared cloud runner retirement marker before any in-memory containment is handed off. */
export async function persistCloudRunnerRetirementRequest(
  pool: Pick<PgPool, "query">,
  serverId: string,
  reason: string,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE runtime_servers
        SET provider_metadata = COALESCE(provider_metadata, '{}'::jsonb)
              || jsonb_build_object($2::text, NOW()::text, $3::text, $4::text),
            updated_at = NOW()
      WHERE id = $1 AND provider = '${RUNTIME_PROVIDER_CLOUD_RUNNER}' AND status <> 'deleted'`,
    [serverId, CLOUD_RUNNER_RETIRE_REQUESTED_AT_KEY, CLOUD_RUNNER_RETIRE_REASON_KEY, reason],
  );
  return result.rowCount === 1;
}

type RuntimeRetirementServerStore = Pick<RuntimeServerStore, "getServer" | "transitionStatus">;

export interface ProviderAuthRuntimeRetirementInput {
  serverId: string;
  heldLocks: NonNullable<CloudRunnerRetireOptions["heldLocks"]>;
  finalizingSessionId: string;
  releaseContainment: ProviderAuthContainmentRelease | null;
}

export function createProviderAuthRuntimeRetirer(input: {
  serverStore: RuntimeRetirementServerStore;
  persistCloudRunnerRetirementRequest?: (serverId: string, reason: string) => Promise<boolean>;
  provisioningWorker?: Pick<ProvisioningWorker, "teardownServer">;
  retireCloudRunnerServer?: CloudRunnerServerRetirer;
}): (retirement: ProviderAuthRuntimeRetirementInput) => Promise<"retired" | "pending"> {
  return async ({ serverId, heldLocks, finalizingSessionId, releaseContainment }) => {
    const releaseAfterDeletion = async () => {
      if (!releaseContainment) throw new Error("Provider auth containment callback is unavailable after retirement");
      await releaseContainment({ runtimeDestroyed: true });
    };
    const queueCloudRunnerRetirement = async (reason: unknown) => {
      if (
        !input.persistCloudRunnerRetirementRequest ||
        !(await input.persistCloudRunnerRetirementRequest(serverId, CLOUD_RUNNER_PROVIDER_AUTH_RETIRE_REASON))
      ) {
        throw new Error(`${CLOUD_RUNNER_NAME} runtime could not be durably queued for retirement`, { cause: reason });
      }
      if (!releaseContainment) {
        throw new Error("Provider auth containment callback is unavailable after retirement hand-off", {
          cause: reason,
        });
      }
      // The marker fences new runner commands. The containment callback transfers
      // the account lease to a dead holder, so the recorded live copy still blocks
      // every other project until the sweep proves this server was deleted.
      await releaseContainment({ retirementQueued: true, retirementServerId: serverId });
      log.warn(`provider auth runtime retirement queued for the ${CLOUD_RUNNER_NAME} retry sweep`, {
        server_id: serverId,
        error: formatErrorChain(reason),
      });
    };
    const current = await input.serverStore.getServer(serverId);
    if (current?.status === "deleted") {
      await releaseAfterDeletion();
      return "retired";
    }
    if (current?.provider === RUNTIME_PROVIDER_CLOUD_RUNNER) {
      if (!input.retireCloudRunnerServer) {
        throw new Error(`${CLOUD_RUNNER_NAME} runtime retirement owner is unavailable`);
      }
      let result: CloudRunnerRetireResult | null;
      try {
        result = await input.retireCloudRunnerServer(serverId, { heldLocks, finalizingSessionId });
      } catch (error) {
        await queueCloudRunnerRetirement(error);
        return "pending";
      }
      if (!result) throw new Error(`${CLOUD_RUNNER_NAME} runtime retirement owner is unavailable`);
      if (result.outcome === "kept" || result.outcome === "deleting") {
        await queueCloudRunnerRetirement(
          result.outcome === "kept"
            ? new Error(`${CLOUD_RUNNER_NAME} runtime retirement retained by ${result.guard} guard`)
            : new Error(`${CLOUD_RUNNER_NAME} runtime retirement is waiting for provisioning to finish`),
        );
        return "pending";
      }
      await releaseAfterDeletion();
      return "retired";
    }
    if (current?.provider !== RUNTIME_PROVIDER_DIGITALOCEAN) {
      throw new Error("Persistent runtime has no supported retirement owner");
    }
    const transitioned = await input.serverStore.transitionStatus(serverId, "deleting", [
      "active",
      "rebooting",
      "paused",
      "payment_past_due",
      "suspended",
      "abuse_suspended",
    ]);
    const retired = transitioned ?? (await input.serverStore.getServer(serverId));
    if (retired?.status === "deleted") {
      await releaseAfterDeletion();
      return "retired";
    }
    if (retired?.status !== "deleting") {
      throw new Error("Persistent runtime could not be durably retired after credential release failure");
    }
    if (!input.provisioningWorker) {
      throw new Error("Persistent runtime teardown owner is unavailable");
    }
    await input.provisioningWorker.teardownServer(serverId);
    const deleted = await input.serverStore.getServer(serverId);
    if (deleted?.status !== "deleted") {
      throw new Error("Persistent runtime teardown completed without durable deletion proof");
    }
    await releaseAfterDeletion();
    return "retired";
  };
}
