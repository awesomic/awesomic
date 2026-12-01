import { resolveTxt } from "node:dns/promises";
import type Redis from "ioredis";
import { createAccountDeletionService } from "@/account-deletion/service.ts";
import { defaultAgentDevServerManager } from "@/agent/dev-server.ts";
import type { AgentInterruptRegistry } from "@/agent/interrupts.ts";
import { interruptProviderAccountEverywhere, publishAgentStop } from "@/agent/remote-stop.ts";
import {
  createAccountAppConnectionRevoker,
  createAccountAppPartnerSweep,
  createConfiguredComposioClient,
} from "@/apps/app-connection-revoke.ts";
import type { BrowserCleanupService } from "@/browser-store/member-cleanup.ts";
import type { PgPool } from "@/db/pool.ts";
import { deleteGalleryItemPublishContent } from "@/gallery-publish/delete.ts";
import type { CustomHostnameRegistry } from "@/integrations/cloudflare-custom-hostnames.ts";
import { createProviderSubscriptionStore } from "@/integrations/provider-subscription-store.ts";
import { revokeUserGithubGrant } from "@/integrations/user-github-connection.ts";
import type { ProvisioningWorker } from "@/runtime/provisioning-worker.ts";
import type { RuntimeBillingService } from "@/runtime/runtime-billing-service.ts";
import type { RuntimeServerStore } from "@/runtime/runtime-server-store.ts";
import type { RuntimeTokenStore } from "@/runtime/runtime-token-store.ts";
import { CLOUD_RUNNER_NAME, RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import type { CloudRunnerServerRetirer } from "@/sandbox/cloud-runner/runner-lane-composition.ts";
import type { RunnerRpcTransport } from "@/sandbox/digitalocean/runner-rpc.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";
import { getStorageDriver } from "@/storage/index.ts";
import type { TaskResourceCleanupAuthority } from "@/tasks/resource-cleanup-authority.ts";
import { createAuthMiddleware } from "./middleware/auth.ts";
import { withErrorHandler } from "./middleware/error-handler.ts";
import { createAccountDeletionRoutes, withAccountDeletionPreAuthGuard } from "./routes/account-deletion.ts";
import { type CustomDomainDns, hasOwnershipProof, withHostnameLock } from "./routes/sites-custom-domains.ts";
import { stopTaskAppRuntime } from "./routes/task-app-runtime-cleanup.ts";
import { deleteTaskResources, type ResolvedTaskDeleteDeps, resolveTaskDeleteDeps } from "./routes/task-delete.ts";
import type { UserSseConnectionRegistry } from "./user-sse-connection-registry.ts";

const ACCOUNT_DELETION_RECONCILE_INTERVAL_MS = 5_000;

export interface AccountDeletionCompositionDeps {
  pool: PgPool;
  agentInterruptRegistry?: AgentInterruptRegistry;
  /** Carries a provider account revocation to the other live worker (release overlap). */
  redis?: Pick<Redis, "publish">;
  /** Cancels with the billing owner and drops local billing rows; absent when billing is not wired. */
  deleteAccountBilling?: (userId: string) => Promise<void>;
  /** Books every plan-per-member seat this person still costs down to Free; absent without a billing owner. */
  scheduleUserTeamPlansFree?: (userId: string) => Promise<void>;
  runtimeServersEnabled?: boolean;
  runtimeServerStore?: RuntimeServerStore;
  runtimeTokenStore?: RuntimeTokenStore;
  runtimeRunnerTransport?: RunnerRpcTransport;
  runtimeBillingService?: RuntimeBillingService;
  runtimeProvisioningWorker?: ProvisioningWorker;
  retireCloudRunnerServer?: CloudRunnerServerRetirer;
  userSseConnections?: UserSseConnectionRegistry;
  customHostnames?: CustomHostnameRegistry | null;
  /** The in-app browser (`ServerBrowserDeps`): the person's browsers are stopped before their data goes. */
  browser?: { runtime: { service: BrowserCleanupService } };
  /** The runner hub serves deletion routes but never owns the reconciler. */
  startReconciler?: boolean;
}

type AccountDeletionRuntimeTeardownDeps = Pick<
  AccountDeletionCompositionDeps,
  "runtimeServerStore" | "runtimeBillingService" | "runtimeProvisioningWorker" | "retireCloudRunnerServer"
>;

export async function teardownRuntimeServer(deps: AccountDeletionRuntimeTeardownDeps, serverId: string): Promise<void> {
  const server = await deps.runtimeServerStore?.getServer(serverId);
  if (!server || server.status === "deleted") return;
  if (server.provider === RUNTIME_PROVIDER_CLOUD_RUNNER) {
    const retired = await deps.retireCloudRunnerServer?.(serverId);
    if (!retired) {
      throw new Error(`Account deletion ${CLOUD_RUNNER_NAME} cleanup is unavailable`);
    }
    if (retired.outcome === "kept")
      throw new Error(`Account deletion ${CLOUD_RUNNER_NAME} cleanup is waiting on ${retired.guard}`);
    if (retired.outcome === "deleting")
      throw new Error(`Account deletion ${CLOUD_RUNNER_NAME} cleanup is still deleting the VM`);
    return;
  }
  if (!deps.runtimeBillingService || !deps.runtimeProvisioningWorker) {
    throw new Error("Account deletion runtime cleanup is unavailable");
  }
  if (server.stripe_subscription_id) await deps.runtimeBillingService.cancelAndRefund(server, "unused_period");
  await deps.runtimeProvisioningWorker.teardownServer(serverId);
}

/**
 * Only a domain that proved ownership can have a Studio registration; any other
 * same-named hostname on the zone is not ours to delete. Without Cloudflare
 * configured this fails closed: the deletion's reconciler retries once the
 * settings are back, instead of leaving a billed registration.
 *
 * Deletion listed the domain earlier; an admin transfer may have moved it to a
 * surviving project since. So the check and the Cloudflare call run under the
 * hostname lock a transfer takes, on the row as it is now: a row no longer on a
 * deleted project keeps its registration (it serves the project it moved to).
 */
export async function removeCustomHostname(
  deps: Pick<AccountDeletionCompositionDeps, "customHostnames" | "pool">,
  domain: { id: string; hostname: string; status: string },
  deletedProjectIds: readonly string[],
  dns: CustomDomainDns = { resolveTxt },
): Promise<void> {
  const log = createLogger("account-deletion");
  await withHostnameLock(deps.pool, domain.hostname, async (client) => {
    const current = await client.query<{ id: string; hostname: string; status: string }>(
      `SELECT domain.id, domain.hostname, domain.status
         FROM site_domains domain
         JOIN sites site ON site.id = domain.site_id
        WHERE domain.id = $1 AND site.project_id = ANY($2::uuid[])`,
      [domain.id, deletedProjectIds],
    );
    const row = current.rows[0];
    if (!row) {
      log.info("custom domain left a deleted project before cleanup; its Cloudflare registration stays", {
        domainId: domain.id,
      });
      return;
    }
    if (!(await hasOwnershipProof(row, dns, deps.customHostnames ?? null))) {
      log.warn("custom domain deleted without Cloudflare cleanup: ownership never proven", { domainId: row.id });
      return;
    }
    if (!deps.customHostnames) throw new Error("Account deletion custom domain cleanup is unavailable");
    await deps.customHostnames.remove(row.hostname);
  });
}

interface AccountDeletionTaskCleanupInput {
  id: string;
  project_id: string | null;
  team_id: string | null;
  cleanup_authority?: TaskResourceCleanupAuthority;
}

/** Account deletion keeps the strict cleanup error so its durable operation can retry with captured authority. */
export async function deleteAccountTaskResources(
  pool: PgPool,
  taskDeleteDeps: ResolvedTaskDeleteDeps,
  task: AccountDeletionTaskCleanupInput,
  cleanup: typeof deleteTaskResources = deleteTaskResources,
): Promise<void> {
  await cleanup(pool, task.id, task, taskDeleteDeps, task.cleanup_authority);
}

export function createAccountDeletionComposition(deps: AccountDeletionCompositionDeps) {
  const providerStore = createProviderSubscriptionStore(deps.pool);
  const stopPublisher = deps.redis;
  const taskDeleteDeps = resolveTaskDeleteDeps({
    beginTaskDrain: deps.agentInterruptRegistry?.beginTaskDrain.bind(deps.agentInterruptRegistry),
    publishSessionStop: stopPublisher ? (sessionId) => publishAgentStop(stopPublisher, sessionId) : undefined,
    stopTaskAppRuntime: (input) =>
      stopTaskAppRuntime(input, {
        manager: defaultAgentDevServerManager,
        runtimeServersEnabled: deps.runtimeServersEnabled,
        runtimeServerStore: deps.runtimeServerStore,
        runtimeTokenStore: deps.runtimeTokenStore,
        runtimeRunnerTransport: deps.runtimeRunnerTransport,
      }),
  });
  const appsClient = createConfiguredComposioClient(loadConfigSafe());
  const service = createAccountDeletionService(deps.pool, {
    revokeGithubGrant: async (userId) => {
      await revokeUserGithubGrant(deps.pool, userId);
    },
    revokeProviderAccount: async (userId, accountId) => {
      await providerStore.revokeAccount(userId, accountId);
      if (!deps.agentInterruptRegistry) return;
      // The account's turns may run on the other worker during a release overlap.
      if (deps.redis) {
        await interruptProviderAccountEverywhere(deps.agentInterruptRegistry, deps.redis, accountId, log);
      } else await deps.agentInterruptRegistry.interruptProviderAccount(accountId);
    },
    revokeAppConnection: createAccountAppConnectionRevoker(deps.pool, appsClient),
    removeAppPartnerAccounts: createAccountAppPartnerSweep(appsClient),
    teardownRuntimeServer: (serverId) => teardownRuntimeServer(deps, serverId),
    deleteBillingAccount: async (userId) => {
      if (!deps.deleteAccountBilling) throw new Error("Account deletion billing cleanup is unavailable");
      await deps.deleteAccountBilling(userId);
    },
    // A team seat outlives the person's account: the team is billed for it until
    // the next renewal, so it has to be booked down while the user still exists
    // to find it by.
    scheduleTeamMemberToFree: deps.scheduleUserTeamPlansFree,
    storage: getStorageDriver(),
    deleteTask: (task) => deleteAccountTaskResources(deps.pool, taskDeleteDeps, task),
    deleteGalleryContent: deleteGalleryItemPublishContent,
    removeCustomHostname: (domain, deletedProjectIds) => removeCustomHostname(deps, domain, deletedProjectIds),
    disconnectUserStreams: (userId) => deps.userSseConnections?.disconnectUser(userId),
    ...(deps.browser ? { browser: deps.browser.runtime.service } : {}),
  });
  const handlers = createAccountDeletionRoutes(service);
  const { withAuth } = createAuthMiddleware(deps.pool);
  const routes = {
    preview: withErrorHandler(withAccountDeletionPreAuthGuard(withAuth(handlers.preview))),
    confirm: withErrorHandler(withAccountDeletionPreAuthGuard(withAuth(handlers.confirm))),
    status: withErrorHandler(handlers.status),
  };
  const log = createLogger("account-deletion");
  const timer =
    (deps.startReconciler ?? true)
      ? setInterval(() => {
          void service.processPending().catch((error) => {
            log.error("account deletion reconciler attempt failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }, ACCOUNT_DELETION_RECONCILE_INTERVAL_MS)
      : null;
  timer?.unref?.();

  return {
    routes,
    stop(): void {
      if (timer) clearInterval(timer);
    },
  };
}
