import { bindAppSettings } from "@/app-settings/app-settings.ts";
import { createUserEventBus, publishChatUserEvent } from "./events/user-event-bus.ts";
/**
 * Worker Engine entry point.
 * Wires all services together, starts HTTP server and queue worker.
 * Handles SIGTERM/SIGINT for graceful Docker shutdown.
 */

import Redis from "ioredis";
import { loadAdConversionsConfig } from "./ad-conversions/senders.ts";
import {
  type AccountFactsSweepDaemon,
  createAccountFactsSweepDaemon,
} from "./admin-profiles/account-facts-sweep-daemon.ts";
import { createAccountCatalogReader, loadAgentAccountContext } from "./agent/account-context.ts";
import { extractPromptArtifactContext } from "./agent/artifact-context.ts";
import { finalizeArtifacts, resolveArtifactFinalizationOutcome } from "./agent/artifact-finalization.ts";
import { type ArtifactsGcDaemon, createArtifactsGcDaemon } from "./agent/artifacts-gc.ts";
import { buildBudgetDecisionQuestion, isSessionBudgetQuestion } from "./agent/budget-question.ts";
import { type ChatEventBus, createChatEventBus } from "./agent/chat-event-bus.ts";
import { maybeRecordChatRecap } from "./agent/chat-recap-updater.ts";
import { pruneTaskCheckpoints } from "./agent/checkpoints.ts";
import { createAgentExternalEventRegistry } from "./agent/event-registry.ts";
import {
  persistFailedTurnWorkspaceWrites,
  persistFinalizedWorkspaceSideEffects,
  runWithUnprojectedTurnWorkspaceMutationCompensation,
} from "./agent/finalized-workspace-side-effects.ts";
import { createInstantReadRunner } from "./agent/instant-read.ts";
import { type AgentInterruptRegistry, createAgentInterruptRegistry } from "./agent/interrupts.ts";
import { withLiveTurnRelay } from "./agent/live-turn-relay.ts";
import {
  createOrphanSessionRecoveryDaemon,
  type OrphanSessionRecoveryDaemon,
  recoverOrphanedAgentSessions,
} from "./agent/orphan-session-recovery.ts";
import { extractPromptAttachments } from "./agent/prompt-attachments.ts";
import { createCodexAccountLock, createCodexAccountLockProbes } from "./agent/provider-auth/codex-account-lock.ts";
import { cursorFakeBrokerEnabled } from "./agent/provider-auth/cursor-fake-broker.ts";
import { providerAuthSelectionMetrics } from "./agent/provider-auth/metrics.ts";
import { parseStoredAgentModelToggles } from "./agent/provider-auth/model-toggles.ts";
import { createProviderCredentialMaterializer } from "./agent/provider-auth/provider-credential-materializer.ts";
import { createProviderAuthRuntime } from "./agent/provider-auth/runtime.ts";
import { createProviderAuthRuntimeStore } from "./agent/provider-auth/runtime-store.ts";
import { createProviderAuthSelectionResolver } from "./agent/provider-auth/selection.ts";
import { scriptedTurnsEnabled } from "./agent/provider-auth/staging-fake-provider.ts";
import {
  createAgentQuestionAnswerRegistry,
  createQuestion,
  formatAnswerTurnPrompt,
  listAnswerablePending,
} from "./agent/questions.ts";
import { attachRemoteStopListener } from "./agent/remote-stop.ts";
import { createRunAgentTurnRegistry, startRunAgentRelay } from "./agent/run-agent/cross-worker.ts";
import { type AgentSession, type AgentSessionStore, createAgentSessionStore } from "./agent/session.ts";
import { syncTaskStatusFromSession } from "./agent/task-status-sync.ts";
import { createTitleRegenTrigger } from "./agent/title-updater.ts";
import { recordTurnResultAndNextSteps } from "./agent/turn-next-steps-updater.ts";
import { TURN_TIMING_FIELD_NAMES, type TurnTimingMarks } from "./agent/turn-timing.ts";
import type { TurnTouchedFile } from "./agent/turn-touched-files.ts";
import { loadAgentUserProfileContext } from "./agent/user-profile-context.ts";
import { registerGeneratedVideoDownloads } from "./agent/video-artifact-manifest.ts";
import { extractPromptVideoContext } from "./agent/video-selection-context.ts";
import { combineWorkspaceTurnNotices } from "./agent/workspace-pull-truncation-notice.ts";
import {
  buildSiteAutoPublishFailureNotice,
  countPublishedSiteUpdates,
  summarizeSiteAutoPublishFailures,
  syncWorkspaceToProjectFilesAndPublishReady,
} from "./agent/workspace-sync.ts";
import { buildWorkspaceUploadDeletionNotice } from "./agent/workspace-upload-deletion-notice.ts";
import { createHostAppsRuntime } from "./api/apps-composition.ts";
import { resolvePromptAttachments as resolveDurablePromptAttachments } from "./api/lib/agent-message-attachments.ts";
import type { AgentMessageQueue } from "./api/routes/agent-message.ts";
import type { ScheduledRunFire } from "./api/routes/scheduled-runs.ts";
import { withVercelAppTaskLock } from "./api/routes/vercel-app-task-lock.ts";
import type { ServerInstance } from "./api/server.ts";
import { createServer } from "./api/server.ts";
import { createTaskStore } from "./api/task-db.ts";
import { type AppCatalogSyncDaemon, startConfiguredAppCatalogSync } from "./apps/app-catalog-sync.ts";
import { type AppUsageReconcilerDaemon, createConfiguredAppUsageReconciler } from "./apps/app-usage-reconciler.ts";
import { configuredAppOrigin } from "./auth/auth-email.ts";
import { prepareInstallState } from "./auth/setup-code.ts";
import { startAwesomicCloudTimer } from "./awesomic-cloud/heartbeat.ts";
import { type CourtesyRenewalDaemon, createCourtesyRenewalDaemon } from "./billing/courtesy-renewal-daemon.ts";
import { createDriveStorageSweepDaemon, type DriveStorageSweepDaemon } from "./billing/drive-storage-sweep-daemon.ts";
import type { TrialEndingEmailDaemon } from "./billing/trial-ending-email.ts";
import { createWorkerBrowser, withBrowserVmLeases } from "./browser/composition.ts";
import { createRunSummaryWriter } from "./chat-agent/run-summary-writer.ts";
import { runMigrations } from "./db/migrate.ts";
import type { PgPool } from "./db/pool.ts";
import {
  checkHealth as checkDbHealth,
  closePool,
  createPool,
  perWorkerConnectionReserve,
  RUNNER_HUB_LOCK_POOL_MAX,
  RUNNER_HUB_POOL_MAX,
  safePoolCeiling,
  WORKER_DEV_SERVER_OPERATION_LOCK_POOL_MAX,
} from "./db/pool.ts";
import { createEmailSenderFromEnv } from "./email/email-sender.ts";
import { createLifecycleEmailComposition } from "./email/lifecycle/composition.ts";
import type { LifecycleEmailDaemon } from "./email/lifecycle/sweep.ts";
import type { EventBus } from "./events/event-bus.ts";
import { createEventBus } from "./events/event-bus.ts";
import type { EventStore } from "./events/event-store.ts";
// Module imports
import { createEventStore } from "./events/event-store.ts";
import {
  createProjectEventBus,
  PROJECT_CHATS_CHANGED_EVENT_TYPE,
  type ProjectEventBus,
  publishProjectEvent,
} from "./events/project-event-bus.ts";
import { createSeqGenerator } from "./events/seq-generator.ts";
import { startFigParseWorker } from "./figma/fig-parse-worker.ts";
import { createGalleryCoverRuntime } from "./gallery-covers/runtime.ts";
import type { GalleryCoverWorkerHandle } from "./gallery-covers/worker.ts";
import {
  createGalleryMediaOptimizeWorker,
  type GalleryMediaOptimizeWorkerHandle,
} from "./gallery-media/optimize-worker.ts";
import { createOrphanSweepDaemon } from "./imports/orphan-sweep.ts";
import { createClaudeUsageSnapshotStore } from "./integrations/claude-usage-snapshot.ts";
import { createCloudflareCustomHostnames } from "./integrations/cloudflare-custom-hostnames.ts";
import { loadStoredServerProviderKeysAtBoot } from "./integrations/instance-provider-keys.ts";
import {
  providerSubscriptionFlags,
  providerSubscriptionHostSingleWorkerAttested,
} from "./integrations/provider-subscription-contract.ts";
import { createProviderSubscriptionStore } from "./integrations/provider-subscription-store.ts";
import { announceBriefTurnSettled } from "./marketplace/brief-settlement.ts";
import { customerMigrationConfig, startMarketplaceCustomerMigration } from "./marketplace/customer-migration.ts";
import { createKeyAwareMemoryRefreshComposition } from "./memory/memory-refresh-composition.ts";
import type { MemoryRefreshDaemon } from "./memory/memory-refresh-daemon.ts";
import { createBrokeredMediaLedger } from "./monitoring/brokered-media-ledger.ts";
import { createCostAggregator } from "./monitoring/cost-aggregator.ts";
import { createCursorAdminClient } from "./monitoring/cursor/admin-client.ts";
import { type CursorUsageSweepDaemon, createCursorUsageSweepDaemon } from "./monitoring/cursor/sweep-daemon.ts";
import type { ExtractedGeneratedVideo } from "./monitoring/mcp-generated-video-extractor.ts";
import {
  createProviderCreditRunwayDaemon,
  type ProviderCreditRunwayDaemon,
} from "./monitoring/provider-credit-runway-daemon.ts";
import { flushSentry } from "./monitoring/sentry.ts";
import { bindStudioProviderSpendLedger } from "./monitoring/studio-provider-spend.ts";
import { createUsageStore } from "./monitoring/usage-store.ts";
import { createNewUserDigestComposition } from "./new-user-digest/composition.ts";
import type { NewUserDigestDaemon } from "./new-user-digest/daemon.ts";
import { loadOpenAiAdsConfig } from "./openai-ads/config.ts";
import { startUploadChunkWorker } from "./project-files/upload-chunk-worker.ts";
import {
  createProjectChatsDeliveryReconciler,
  type ProjectChatsDeliveryReconciler,
} from "./projects/project-chats-delivery-reconciler.ts";
import type { ProjectRuntimeMove } from "./projects/project-runtime-move.ts";
import { composeProjectRuntimeMove } from "./projects/project-runtime-move-composition.ts";
import { readProjectRuntimeTarget } from "./projects/project-runtime-target.ts";
import { createNativePushTokenStore } from "./push/native-push-token-store.ts";
import { createOneSignalSender } from "./push/onesignal-sender.ts";
import { createTaskAssignmentNotifier } from "./push/task-assignment-notifier.ts";
import { createTaskMentionNotifier } from "./push/task-mention-notifier.ts";
import { createTaskSettlementNotifier } from "./push/task-settlement-notifier.ts";
import { createWebPushDeliveryStore } from "./push/web-push-delivery-store.ts";
import { createWebPushSender } from "./push/web-push-sender.ts";
import { createCrashTerminalTransitionHandler } from "./queue/agent-crash-terminal-transition.ts";
import { requireResolvedAgentPrompt } from "./queue/agent-turn-prompt.ts";
import {
  type AgentSuccessfulTurnResult,
  type AgentTurnJobPayload,
  type AgentWorker,
  createAgentWorker,
  enqueueAgentTurn,
  findAcceptedAgentTurn,
  findQueuedAgentTurn,
} from "./queue/agent-worker.ts";
import { startCrawlWorker } from "./queue/crawl-worker.ts";
import { openJobOwnershipSession } from "./queue/job-ownership-lock.ts";
import type { QueueManager } from "./queue/queue-manager.ts";
import { createQueueManager } from "./queue/queue-manager.ts";
import {
  acquireRuntimeTurnLock,
  HOST_PROVIDER_AUTH_RUNTIME_LOCK_ID,
  type RuntimeTurnLockClient,
} from "./queue/runtime-turn-lock.ts";
import {
  closeRuntimeTurnLockPool,
  createRuntimeTurnLockPool,
  RUNTIME_TURN_LOCK_POOL_CLOSE_TIMEOUT_MS,
  RuntimeTurnLockPoolCloseResult,
  workerRuntimeTurnLockPoolMax,
} from "./queue/runtime-turn-lock-pool.ts";
import { createDurableSessionBudgetGuard, createPostgresSessionBudgetSource } from "./queue/session-cost-guard.ts";
import { recoverStaleQueueEntries, startStaleQueueRecovery } from "./queue/stale-queue-recovery.ts";
import { commitCompletedTurnProviderReply } from "./queue/turn-provider-completion.ts";
import { defaultVideoGenConcurrency, startVideoGenerationWorker } from "./queue/video-generation-worker.ts";
import {
  createMockFfmpegRunner,
  createMockImageClient,
  createMockReviewClient,
  createMockVideoClient,
  shouldUseMockProvider,
} from "./queue/video-worker-mock-clients.ts";
import {
  type AgentTurnStartupAdmission,
  createAgentTurnStartupAdmission,
} from "./runtime/agent-turn-startup-admission.ts";
import { startCapacityHistory, stopCapacityHistory } from "./runtime/capacity-history.ts";
import {
  closeDevServerOperationLockPool,
  createDevServerOperationLockPool,
} from "./runtime/dev-server-operation-lock-pool.ts";
import { checkHostChatIsolationAtBoot } from "./runtime/host-chat-isolation.ts";
import {
  createProviderAuthRuntimeRetirer,
  persistCloudRunnerRetirementRequest,
} from "./runtime/provider-auth-runtime-retirement.ts";
import { startProvisioningDaemon } from "./runtime/provisioning-daemon.ts";
import { createProvisioningReaperDaemon, type ProvisioningReaperDaemon } from "./runtime/provisioning-reaper-daemon.ts";
import { createProvisioningWorker } from "./runtime/provisioning-worker.ts";
import { type RuntimeRunnerRole, runsAgentTurns } from "./runtime/runner-role.ts";
import { selectRuntimeBackendKind } from "./runtime/runtime-backend-selection.ts";
import { createRuntimeBillingService } from "./runtime/runtime-billing-service.ts";
import { createRuntimeEventStore } from "./runtime/runtime-event-store.ts";
import { createRuntimeHealthWatchdog, type RuntimeHealthWatchdog } from "./runtime/runtime-health-watchdog.ts";
import { startRuntimeMetrics } from "./runtime/runtime-metrics.ts";
import { createRuntimeServerStore } from "./runtime/runtime-server-store.ts";
import { createRuntimeTokenStore } from "./runtime/runtime-token-store.ts";
import { createRuntimeUsageSweepDaemon, type RuntimeUsageSweepDaemon } from "./runtime/runtime-usage-sweep-daemon.ts";
import { VercelSandboxBackend } from "./sandbox/backends/vercel.ts";
import { createCloudRunnerLaneBoot } from "./sandbox/cloud-runner/runner-lane-boot.ts";
import type { CloudRunnerLaneComposition } from "./sandbox/cloud-runner/runner-lane-composition.ts";
import { createDigitalOceanClient } from "./sandbox/digitalocean/digitalocean-client.ts";
import { createProjectDriveRuntime } from "./sandbox/project-drive-runtime.ts";
import { defaultProjectVmReaperDeps, runProjectVmReapPass } from "./sandbox/project-vm-reaper.ts";
import { createCursorIssuerLifecycleStore } from "./sandbox/proxy/cursor-issuer-lifecycle-store.ts";
import { type CursorIssuerReconciler, createCursorIssuerReconciler } from "./sandbox/proxy/cursor-issuer-reconciler.ts";
import {
  createSandboxUsageSweepDaemon,
  type SandboxUsageSweepDaemon,
} from "./sandbox/proxy/sandbox-usage-sweep-daemon.ts";
import { SpendReservationStore } from "./sandbox/proxy/spend-reservation.ts";
import { createSandboxReaperDaemon, type SandboxReaperDaemon } from "./sandbox/reaper.ts";
import { CHAT_SANDBOX_IDLE_DESTROY_MS } from "./sandbox/task-sandbox-idle-eligibility.ts";
import { createVercelStartupReadinessMonitor, type VercelStartupReadinessMonitor } from "./sandbox/vercel-readiness.ts";
import { createScheduleDaemon, type ScheduleDaemon } from "./scheduler/schedule-daemon.ts";
import { dispatchClaimedFire, type ScheduledTurnDeps } from "./scheduler/start-scheduled-turn.ts";
import { createSchedulingStore } from "./scheduling/scheduling-service.ts";
import { loadConfig, parseBoundedPositiveInt, type WorkerConfig } from "./shared/config.ts";
import { AgentTurnAdmissionStartingError } from "./shared/errors.ts";
import { workerStartedEvent } from "./shared/log-events.ts";
import { createLogger, formatErrorChain } from "./shared/logger.ts";
import { serverProviderKey } from "./shared/server-provider-keys.ts";
import { emitStartupConfigWarnings } from "./shared/startup-warnings.ts";
import { resolveWorkerShutdownTimings, WORKER_STOP_GRACE_ENV } from "./shared/worker-shutdown-timings.ts";
import { getStorageDriver } from "./storage/index.ts";
import { createCheckpointRetentionRule } from "./storage/rules/checkpoint-retention.ts";
import { createStorageSweepDaemon, type StorageSweepDaemon } from "./storage/sweep-daemon.ts";
import { createWorkItemChangedPublisher } from "./tasks/work-item-changed-publisher.ts";
import { createWorkItemStageObserver } from "./tasks/work-item-stage.ts";
import { PROBE_FAILURE_HINT, runImageModelProbe } from "./tools/imagegen/probe.ts";
import { closePageScreenshotBrowser } from "./tools/page-screenshot.ts";
import { closeTaskPreviewBrowser } from "./tools/task-preview-capture.ts";
import { logVercelStartupReadinessEvent } from "./vercel-startup-readiness-log.ts";

const log = createLogger("main");
const logRedis = createLogger("redis");
const logShutdown = createLogger("shutdown");

// ---------------------------------------------------------------------------
// Application context — holds references for graceful shutdown
// ---------------------------------------------------------------------------

interface AppContext {
  config: WorkerConfig;
  db: PgPool;
  providerConnectionAuthLockPool: PgPool | null;
  runtimeTurnLockPool: PgPool | null;
  devServerOperationLockPool: PgPool;
  cursorIssuerReconciler: CursorIssuerReconciler;
  redisPub: Redis;
  redisSub: Redis;
  redisProjectSub: Redis;
  redisUserSub: Redis;
  redisChatSub: Redis;
  closeJobOwnershipSession: () => Promise<void>;
  staleQueueRecovery: { stop(): void };
  eventStore: EventStore;
  eventBus: EventBus;
  projectEventBus: import("./events/project-event-bus.ts").ProjectEventBus;
  userEventBus: import("./events/user-event-bus.ts").UserEventBus;
  queueManager: QueueManager;
  crawlWorker: import("./queue/crawl-worker.ts").CrawlWorkerHandle;
  figParseWorker: import("./figma/fig-parse-worker.ts").FigParseWorkerHandle;
  uploadChunkWorker: { shutdown(): Promise<void> };
  agentWorker: AgentWorker;
  chatEventBus: ChatEventBus;
  agentInterruptRegistry: AgentInterruptRegistry;
  agentSessionStore: AgentSessionStore;
  videoGenerationWorker: import("./queue/video-generation-worker.ts").VideoGenerationWorkerHandle;
  server: ServerInstance;
  orphanImportsSweep: ReturnType<typeof createOrphanSweepDaemon> | null;
  marketplaceCustomerMigration: ReturnType<typeof startMarketplaceCustomerMigration> | null;
  artifactsGcDaemon: ArtifactsGcDaemon | null;
  orphanSessionRecoveryDaemon: OrphanSessionRecoveryDaemon | null;
  sandboxReaperDaemon: SandboxReaperDaemon | null;
  storageSweepDaemon: StorageSweepDaemon | null;
  scheduleDaemon: ScheduleDaemon | null;
  memoryRefreshDaemon: MemoryRefreshDaemon | null;
  trialEndingEmailDaemon: TrialEndingEmailDaemon | null;
  lifecycleEmailDaemon: LifecycleEmailDaemon | null;
  newUserDigestDaemon: NewUserDigestDaemon | null;
  provisioningDaemonStop: (() => void) | null;
  provisioningReaperDaemon: ProvisioningReaperDaemon | null;
  runtimeUsageSweepDaemon: RuntimeUsageSweepDaemon | null;
  cloudRunnerLane: CloudRunnerLaneComposition;
  sandboxUsageSweepDaemon: SandboxUsageSweepDaemon | null;
  driveStorageSweepDaemon: DriveStorageSweepDaemon | null;
  courtesyRenewalDaemon: CourtesyRenewalDaemon;
  accountFactsSweepDaemon: AccountFactsSweepDaemon;
  providerCreditRunwayDaemon: ProviderCreditRunwayDaemon;
  cursorUsageSweepDaemon: CursorUsageSweepDaemon | null;
  appUsageReconciler: AppUsageReconcilerDaemon | null;
  appCatalogSyncDaemon: AppCatalogSyncDaemon | null;
  runtimeHealthWatchdog: RuntimeHealthWatchdog | null;
  galleryCoverWorker: GalleryCoverWorkerHandle | null;
  galleryMediaOptimizeWorker: GalleryMediaOptimizeWorkerHandle;
  projectChatsDeliveryReconciler: ProjectChatsDeliveryReconciler;
}

let ctx: AppContext | null = null;
let isShuttingDown = false;
/**
 * Closes new agent-turn admission. Set when the shutdown grace ends, not at
 * SIGTERM: while in-flight turns finish, a message sent now is still accepted
 * and waits in the durable queue for the next worker instead of failing.
 */
let agentTurnAdmissionClosed = false;
let startupServer: ServerInstance | null = null;
let startupRunnerRole: RuntimeRunnerRole | null = null;
let startupCloudRunnerLane: CloudRunnerLaneComposition | null = null;
let startupVercelReadiness: VercelStartupReadinessMonitor | null = null;

// ---------------------------------------------------------------------------
// Redis connection helper
// ---------------------------------------------------------------------------

const REDIS_MAX_RETRY_ATTEMPTS = 10;
const REDIS_RETRY_BACKOFF_MS = 200;
const REDIS_RETRY_MAX_DELAY_MS = 2000;

function createRedisClient(url: string, label: string): Redis {
  const redis = new Redis(url, {
    maxRetriesPerRequest: 3,
    retryStrategy(times: number): number | null {
      if (times > REDIS_MAX_RETRY_ATTEMPTS) return null;
      return Math.min(times * REDIS_RETRY_BACKOFF_MS, REDIS_RETRY_MAX_DELAY_MS);
    },
    lazyConnect: true,
  });

  redis.on("error", (err: Error) => {
    logRedis.error("Connection error", { label, error: err.message });
  });

  return redis;
}

async function connectRedis(redis: Redis, label: string): Promise<void> {
  await redis.connect();
  logRedis.info("Connected", { label });
}

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

/**
 * SIGTERM lets in-flight agent turns finish on their own for
 * `AGENT_TURN_FINISH_GRACE_MS`, with HTTP still serving them. A turn still
 * running after it is aborted and gets `AGENT_WORKER_ABORT_SETTLE_MS` to save
 * its work, and the process forces its exit at `SHUTDOWN_TIMEOUT_MS`. All three
 * derive from the Compose `stop_grace_period` (`WORKER_STOP_GRACE_SECONDS`), so
 * they stay in step with it.
 */
const {
  shutdownTimeoutMs: SHUTDOWN_TIMEOUT_MS,
  turnFinishGraceMs: AGENT_TURN_FINISH_GRACE_MS,
  abortSettleMs: AGENT_WORKER_ABORT_SETTLE_MS,
  configWarning: shutdownTimingsWarning,
} = resolveWorkerShutdownTimings(process.env[WORKER_STOP_GRACE_ENV]);
if (shutdownTimingsWarning) logShutdown.warn(shutdownTimingsWarning);

/**
 * Slack between the end of capture-browser cleanup and `forceExitTimer`. Without
 * it both timers can expire on the same millisecond and the process can win,
 * killing Chromium's close mid-flight.
 */
const CAPTURE_CLEANUP_FORCE_EXIT_RESERVE_MS = 1_000;

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logShutdown.info("Starting graceful shutdown", { signal });

  // Ask the Marketplace customer migration to stop now, so it finishes its current customer while
  // the drains below run; it is awaited before the pool closes and resumes on the next boot.
  const marketplaceCustomerMigrationStopped = ctx?.marketplaceCustomerMigration?.stop();
  // A draining worker takes no new background work for its whole grace: crawl, .fig parse,
  // upload and video lanes stop claiming now and their in-flight items finish (awaited at
  // step 3). The Trends media optimizer instead aborts its encode and requeues the job.
  // Queue recovery is the live worker's job from here.
  ctx?.staleQueueRecovery.stop();
  const backgroundLanesStopped = ctx
    ? Promise.allSettled([
        ctx.crawlWorker.shutdown(),
        ctx.figParseWorker.shutdown(),
        ctx.uploadChunkWorker.shutdown(),
        ctx.videoGenerationWorker.shutdown(),
        // Kills an in-flight encode; its job goes back to the queue for the next boot.
        ctx.galleryMediaOptimizeWorker.stop(),
      ])
    : null;

  // One process-owned deadline covers every cleanup phase. Capture browsers
  // have their own longer cold-launch allowance, so start their close after
  // HTTP admission stops and let it overlap the durable agent drain. It must
  // never short-circuit session settlement merely because optional Chromium
  // cleanup reports debt.
  const shutdownStartedAt = Date.now();
  const forceExitTimer = setTimeout(() => {
    logShutdown.error("Graceful shutdown timed out, forcing exit", { timeout_ms: SHUTDOWN_TIMEOUT_MS });
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExitTimer.unref();
  /**
   * What the capture holders may still spend, not what a cold launch would like.
   *
   * A holder's own terminal budget covers a full cold launch plus its close, and
   * that is deliberately larger than this process's whole shutdown window. Left
   * unbounded it would still be running when `forceExitTimer` fires, and the
   * Chromium child the holder exists to reap would outlive the worker — the exact
   * orphan this shutdown path prevents. The reserve keeps the close strictly
   * inside the window rather than tying on the same millisecond.
   */
  const captureBrowserCleanupBudgetMs = () =>
    Math.max(0, SHUTDOWN_TIMEOUT_MS - (Date.now() - shutdownStartedAt) - CAPTURE_CLEANUP_FORCE_EXIT_RESERVE_MS);
  const startCaptureBrowserCleanup = async () => {
    const budgetMs = captureBrowserCleanupBudgetMs();
    const [pageScreenshotOutcome, taskPreviewOutcome] = await Promise.all([
      closePageScreenshotBrowser(budgetMs).catch((err: unknown) => {
        logShutdown.error("Page screenshot browser cleanup failed", { error: formatErrorChain(err) });
        return "failed" as const;
      }),
      closeTaskPreviewBrowser(budgetMs).catch((err: unknown) => {
        logShutdown.error("Task preview browser cleanup failed", { error: formatErrorChain(err) });
        return "failed" as const;
      }),
    ]);
    return pageScreenshotOutcome === "completed" && taskPreviewOutcome === "completed" ? "completed" : "failed";
  };

  if (!ctx) {
    try {
      await startupVercelReadiness?.stop();
    } catch (err) {
      logShutdown.error("Startup Vercel readiness cleanup is indeterminate", { error: formatErrorChain(err) });
      process.exit(1);
      return;
    }
    startupCloudRunnerLane?.stop();
    try {
      await startupRunnerRole?.stopHubListener();
    } catch (err) {
      logShutdown.error("Startup runner hub cleanup failed", { error: formatErrorChain(err) });
    }
    await startupServer?.stop().catch((err: unknown) => {
      logShutdown.error("Startup HTTP server cleanup failed", { error: formatErrorChain(err) });
    });
    const captureBrowserCleanupOutcome = await startCaptureBrowserCleanup();
    clearTimeout(forceExitTimer);
    process.exit(captureBrowserCleanupOutcome === "completed" ? 0 : 1);
    return;
  }

  // Let in-flight turns finish before anything they need goes away. HTTP stays
  // up on purpose: the reply streams to the user over SSE, and a Cursor turn
  // calls back through this server's sandbox proxy. The worker claims no new
  // job; messages sent meanwhile stay queued for the next worker.
  // A draining worker takes no new chat, so its slots leave the admin VM tab's fleet now.
  await stopCapacityHistory().catch((err: unknown) => {
    logShutdown.warn("Capacity reading not removed", { error: String(err) });
  });
  const turnsAtSigterm = ctx.agentWorker.inFlightTurns;
  logShutdown.info("Letting in-flight agent turns finish", {
    grace_ms: AGENT_TURN_FINISH_GRACE_MS,
    in_flight_turns: turnsAtSigterm,
  });
  const turnGraceOutcome = await ctx.agentWorker.finishInFlightTurns(AGENT_TURN_FINISH_GRACE_MS);
  const turnsToAbort = ctx.agentWorker.inFlightTurns;
  logShutdown.info("Agent turn grace ended", {
    outcome: turnGraceOutcome,
    finished_turns: Math.max(0, turnsAtSigterm - turnsToAbort),
    aborted_turns: turnsToAbort,
  });
  agentTurnAdmissionClosed = true;

  // Fence autonomous Memory work right after the turn grace. Its abort
  // signal drains the active provider, accounting, issuer, token, and sandbox
  // cleanup while the HTTP Cursor proxy and issuer reconciler are still live.
  let memoryRefreshCleanup: Promise<void> | null = null;
  if (ctx.memoryRefreshDaemon) {
    logShutdown.info("Stopping personal Memory refresh daemon");
    memoryRefreshCleanup = ctx.memoryRefreshDaemon.stop();
  }

  try {
    await memoryRefreshCleanup;
  } catch (err) {
    logShutdown.error("Memory refresh cleanup is indeterminate; preserving proxy and dependencies until force exit", {
      error: formatErrorChain(err),
    });
    await startCaptureBrowserCleanup();
    return;
  }

  // 1. Stop accepting new HTTP connections only after refresh cleanup no
  // longer needs the Cursor proxy.
  logShutdown.info("Stopping HTTP server");
  try {
    await startupVercelReadiness?.stop();
  } catch (err) {
    logShutdown.error("Startup Vercel readiness cleanup is indeterminate; preserving process for reconciliation", {
      error: formatErrorChain(err),
    });
    // Preserving the process for reconciliation must not preserve a browser with
    // it. This return skips the cleanup the happy path starts below, so a shared
    // Chromium would live until the forced exit and orphan its child — the exact
    // lifecycle this file stopped owning. Join the bounded cleanup first.
    await startCaptureBrowserCleanup();
    return;
  }
  try {
    await ctx.server.stop();
  } catch (err) {
    // Provider auth cleanup is part of server shutdown. Keep Redis/DB alive
    // and let the force-exit timer mark the stop unhealthy when residue could
    // not be verified absent.
    logShutdown.error("HTTP server cleanup failed; preserving dependencies until force exit", {
      error: formatErrorChain(err),
    });
    // Same reason as the readiness branch above: dependencies are preserved on
    // purpose, the browser is not.
    await startCaptureBrowserCleanup();
    return;
  }
  try {
    await startupRunnerRole?.stopHubListener();
  } catch (err) {
    logShutdown.error("Runner hub cleanup failed; preserving dependencies until force exit", {
      error: formatErrorChain(err),
    });
    await startCaptureBrowserCleanup();
    return;
  }
  const captureBrowserCleanup = startCaptureBrowserCleanup();

  // 2. Stop v2 agent worker: abort turns that outlived the grace and let them settle.
  logShutdown.info("Stopping v2 agent worker");
  try {
    await ctx.agentWorker.stop({ drainTimeoutMs: AGENT_WORKER_ABORT_SETTLE_MS });
  } catch (err) {
    // Unknown sandbox ownership is not a clean shutdown. Keep dependencies
    // available for reconciliation and let the existing force-exit timer mark
    // the process unhealthy instead of silently abandoning a paid resource.
    logShutdown.error("Agent worker cleanup is indeterminate; preserving dependencies until force exit", {
      error: formatErrorChain(err),
    });
    return;
  }

  logShutdown.info("Stopping Cursor issuer reconciler");
  await ctx.cursorIssuerReconciler.stop();

  // The queue owns a duplicated pub/sub connection for blocking dequeue.
  // Close it after idle worker waits settle and before the shared Redis client.
  await ctx.queueManager.shutdownWakeSubscriber?.().catch((err: unknown) => {
    logShutdown.error("Queue wake subscriber disconnect error", { error: String(err) });
  });

  // 3. Wait for the crawl, .fig parse, upload and video lanes stopped at SIGTERM. A crawl left
  // `running`, a re-queued parse and a `polling` video job all resume on the next boot.
  logShutdown.info("Draining background workers");
  await backgroundLanesStopped;

  // 4d. Wait for the Marketplace customer migration, stopped at the start of shutdown.
  if (marketplaceCustomerMigrationStopped) {
    logShutdown.info("Waiting for the Marketplace customer migration to stop");
    await marketplaceCustomerMigrationStopped;
  }

  // 5. Stop orphan-imports sweep if running
  if (ctx.orphanImportsSweep) {
    logShutdown.info("Stopping orphan-imports sweep");
    ctx.orphanImportsSweep.stop();
  }

  // 4·gc. Stop the artifacts GC daemon
  if (ctx.artifactsGcDaemon) {
    logShutdown.info("Stopping artifacts GC daemon");
    ctx.artifactsGcDaemon.stop();
  }

  // 4a. Stop orphan agent-session watchdog
  if (ctx.orphanSessionRecoveryDaemon) {
    logShutdown.info("Stopping orphan agent-session watchdog");
    ctx.orphanSessionRecoveryDaemon.stop();
  }

  // 4b. Stop the scheduled-runs cron daemon
  if (ctx.provisioningDaemonStop) {
    ctx.provisioningDaemonStop();
  }

  if (ctx.provisioningReaperDaemon) {
    logShutdown.info("Stopping provisioning reaper daemon");
    ctx.provisioningReaperDaemon.stop();
  }

  ctx.runtimeUsageSweepDaemon?.stop();
  ctx.cloudRunnerLane.stop();

  if (ctx.sandboxUsageSweepDaemon) {
    logShutdown.info("Stopping sandbox usage sweep daemon");
    ctx.sandboxUsageSweepDaemon.stop();
  }

  if (ctx.driveStorageSweepDaemon) {
    logShutdown.info("Stopping drive storage sweep daemon");
    ctx.driveStorageSweepDaemon.stop();
  }

  logShutdown.info("Stopping courtesy renewal daemon");
  ctx.courtesyRenewalDaemon.stop();

  logShutdown.info("Stopping account facts sweep daemon");
  ctx.accountFactsSweepDaemon.stop();

  logShutdown.info("Stopping provider credit runway daemon");
  ctx.providerCreditRunwayDaemon.stop();

  if (ctx.trialEndingEmailDaemon) {
    logShutdown.info("Stopping trial ending email daemon");
    await ctx.trialEndingEmailDaemon.stop();
  }

  if (ctx.lifecycleEmailDaemon) {
    logShutdown.info("Stopping lifecycle email daemon");
    await ctx.lifecycleEmailDaemon.stop();
  }

  if (ctx.newUserDigestDaemon) {
    logShutdown.info("Stopping new-user digest daemon");
    await ctx.newUserDigestDaemon.stop();
  }

  if (ctx.cursorUsageSweepDaemon) {
    logShutdown.info("Stopping cursor usage sweep daemon");
    ctx.cursorUsageSweepDaemon.stop();
  }

  if (ctx.appUsageReconciler) {
    logShutdown.info("Stopping app usage reconciliation");
    ctx.appUsageReconciler.stop();
  }
  ctx.appCatalogSyncDaemon?.stop();

  if (ctx.runtimeHealthWatchdog) {
    logShutdown.info("Stopping runtime health watchdog");
    ctx.runtimeHealthWatchdog.stop();
  }

  if (ctx.scheduleDaemon) {
    logShutdown.info("Stopping scheduled-runs daemon");
    ctx.scheduleDaemon.stop();
  }

  await ctx.projectChatsDeliveryReconciler.stop();

  // 4c. Stop the sandbox reaper daemon
  if (ctx.sandboxReaperDaemon) {
    logShutdown.info("Stopping sandbox reaper daemon");
    ctx.sandboxReaperDaemon.stop();
  }

  if (ctx.storageSweepDaemon) {
    logShutdown.info("Stopping storage sweep daemon");
    ctx.storageSweepDaemon.stop();
  }

  if (ctx.galleryCoverWorker) {
    logShutdown.info("Stopping gallery cover worker");
    await ctx.galleryCoverWorker.stop();
  }

  // 6. Shutdown event bus (unsubscribe all)
  logShutdown.info("Shutting down event bus");
  await ctx.eventBus.shutdown();
  await ctx.projectEventBus.shutdown();
  await ctx.userEventBus.shutdown();
  ctx.chatEventBus.shutdown();

  // 7. Close Redis pub connection
  try {
    logShutdown.info("Closing Redis connections");
    ctx.redisPub.disconnect();
    ctx.redisProjectSub.disconnect();
    ctx.redisUserSub.disconnect();
    ctx.redisChatSub.disconnect();
  } catch (err) {
    logShutdown.error("Redis pub disconnect error", { error: String(err) });
  }

  // Note: sub client is disconnected inside eventBus.shutdown()

  // 8. Close database pools
  try {
    logShutdown.info("Closing provider connection-auth lock pool");
    await ctx.providerConnectionAuthLockPool?.end();
  } catch (err) {
    logShutdown.error("Provider connection-auth lock pool close error", { error: String(err) });
  }
  try {
    // Closed after the agent worker drained, so a running turn never loses its ownership lock.
    // A drain that timed out leaves turns and their host provider processes running; the
    // session then ends with the process, never before it, so no other worker reads this one
    // as dead while they live.
    if (ctx.agentWorker.inFlightTurns > 0) {
      logShutdown.warn("Keeping job ownership lock session open until exit", {
        in_flight_turns: ctx.agentWorker.inFlightTurns,
      });
    } else {
      logShutdown.info("Closing job ownership lock session");
      await ctx.closeJobOwnershipSession();
    }
  } catch (err) {
    logShutdown.error("Job ownership lock session close error", { error: String(err) });
  }
  try {
    logShutdown.info("Closing runtime turn lock pool");
    const closeResult = await closeRuntimeTurnLockPool(ctx.runtimeTurnLockPool);
    if (closeResult === RuntimeTurnLockPoolCloseResult.TimedOut) {
      logShutdown.warn("Runtime turn lock pool close timed out; retaining advisory locks until process exit", {
        timeout_ms: RUNTIME_TURN_LOCK_POOL_CLOSE_TIMEOUT_MS,
      });
    }
  } catch (err) {
    logShutdown.error("Runtime turn lock pool close error", { error: String(err) });
  }
  try {
    logShutdown.info("Closing dev-server operation lock pool");
    await closeDevServerOperationLockPool(ctx.devServerOperationLockPool);
  } catch (err) {
    logShutdown.error("Dev-server operation lock pool close error", { error: String(err) });
  }
  try {
    logShutdown.info("Closing database pool");
    await closePool();
  } catch (err) {
    logShutdown.error("Database pool close error", { error: String(err) });
  }

  const captureBrowserCleanupOutcome = await captureBrowserCleanup;
  if (captureBrowserCleanupOutcome !== "completed") {
    logShutdown.error("Capture browser cleanup remained incomplete", {
      outcome: captureBrowserCleanupOutcome,
    });
  }
  clearTimeout(forceExitTimer);
  logShutdown.info("Graceful shutdown complete");
  await flushSentry().catch(() => false);
  process.exit(captureBrowserCleanupOutcome === "completed" ? 0 : 1);
}

// ---------------------------------------------------------------------------
// Main bootstrap
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  log.info("Starting Worker Engine");

  // 1. Load configuration
  const config = loadConfig();
  emitStartupConfigWarnings(config, log);
  checkHostChatIsolationAtBoot(config, log);
  const configuredVercelSnapshotId = config.sandboxBaseSnapshotId;
  let agentTurnStartupAdmission: AgentTurnStartupAdmission | null = null;
  const providerSubscriptionFeatureEnabled = providerSubscriptionFlags().accountsEnabled;
  const providerSubscriptionHostSingleWorkerModeAttested =
    providerSubscriptionFeatureEnabled && providerSubscriptionHostSingleWorkerAttested();
  // Non-secret topology facts, read back per worker when checking a multi-worker deploy.
  const connectionReserve = perWorkerConnectionReserve(config.workerConcurrency);
  log.info("Config loaded", {
    port: config.port,
    concurrency: config.workerConcurrency,
    replicas: config.workerReplicas,
    queue_global_max_active: config.queueGlobalMaxActive,
    connection_reserve: connectionReserve,
    use_vercel_sandbox: config.useVercelSandbox,
    provider_subscription_host_single_worker_attested: providerSubscriptionHostSingleWorkerModeAttested,
    runtime_servers_enabled: config.runtimeServersEnabled,
  });
  // A release runs the old and new worker groups side by side while the old one drains.
  const releaseConnections = 2 * config.workerReplicas * connectionReserve;
  if (releaseConnections > safePoolCeiling()) {
    log.warn("Worker connection budget exceeds the safe share of postgres max_connections", {
      release_connections: releaseConnections,
      safe_ceiling: safePoolCeiling(),
      hint: "Lower WORKER_CONCURRENCY or WORKER_REPLICAS, or raise postgres max_connections.",
    });
  }

  // 2. Create the capped worker pool, or the turn-free hub's 14-connection data pool.
  log.info("Connecting to PostgreSQL");
  const processRunsAgentTurns = runsAgentTurns(config);
  const db = createPool(
    config.databaseUrl,
    processRunsAgentTurns ? config.workerConcurrency : { max: RUNNER_HUB_POOL_MAX },
  );
  // Direct Studio-key model calls record their paid cost in the provider credit ledger from here on.
  bindStudioProviderSpendLedger(db);
  // Admin-editable settings (email senders, …) are read through this pool.
  bindAppSettings(db);
  // Separate one-connection hub lock pools keep lock waits from starving API/token reads.
  const runtimeTurnLockPool = processRunsAgentTurns
    ? createRuntimeTurnLockPool(config.databaseUrl, workerRuntimeTurnLockPoolMax(config.workerConcurrency))
    : createRuntimeTurnLockPool(config.databaseUrl, RUNNER_HUB_LOCK_POOL_MAX);
  const devServerOperationLockPool = processRunsAgentTurns
    ? createDevServerOperationLockPool(config.databaseUrl, WORKER_DEV_SERVER_OPERATION_LOCK_POOL_MAX)
    : createDevServerOperationLockPool(config.databaseUrl, RUNNER_HUB_LOCK_POOL_MAX);
  // A credential-bearing connection can hold the global host advisory lock for
  // the full interactive TTL. Keep that retained PG session out of the host/DO
  // turn-lock pool so a pending login cannot consume turn-entry capacity.
  const providerConnectionAuthLockPool =
    providerSubscriptionFeatureEnabled && processRunsAgentTurns
      ? createRuntimeTurnLockPool(config.databaseUrl, 1)
      : null;
  const acquireProviderConnectionAuthLease = providerConnectionAuthLockPool
    ? () =>
        acquireRuntimeTurnLock({
          connect: async () => (await providerConnectionAuthLockPool.connect()) as unknown as RuntimeTurnLockClient,
          serverId: HOST_PROVIDER_AUTH_RUNTIME_LOCK_ID,
        })
    : undefined;
  const dbHealthy = await checkDbHealth();
  if (!dbHealthy) {
    log.error("Failed to connect to PostgreSQL");
    process.exit(1);
  }
  log.info("PostgreSQL connected");

  // 2b. Auto-migrate DB if enabled (default: true)
  if (config.autoMigrate) {
    const applied = await runMigrations(db);
    if (applied > 0) {
      log.info("Applied pending migrations", { count: applied });
    }
  }

  // 2b'. Provider keys an admin saved in Settings → Models, before anything reads a key
  // (the imagegen probe below). Fails open: a key that cannot be opened reads as unset.
  await loadStoredServerProviderKeysAtBoot(db, log);

  // 2c. Imagegen smoke test — allows up to 45s for local/dev cold starts.
  // Why: stale/non-functional OpenRouter image models keep the connection
  // open with whitespace keep-alive padding for 60s+, the SDK retries 3x
  // per call, and ui_designer eats the entire 30-min STEP_TIMEOUT_MS three
  // attempts in a row before failing — silently.
  // Production uses the shorter 10s observability budget and keeps booting:
  // one transient OpenRouter blip must not stop the worker from coming up.
  if (processRunsAgentTurns) {
    const probe = await runImageModelProbe();
    if (!probe.ok) {
      log.error("Imagegen probe failed", {
        model: probe.model,
        reason: probe.reason,
        bytes_received: probe.bytesReceived,
        duration_ms: probe.durationMs,
        enforcement: probe.enforcement,
        hint: PROBE_FAILURE_HINT,
      });
      if (probe.enforcement === "fail_fast") process.exit(1);
    }
  }

  // 3. Create Redis connections (ioredis requires separate clients for pub/sub)
  log.info("Connecting to Redis");
  const redisPub = createRedisClient(config.redisUrl, "pub");
  const redisSub = createRedisClient(config.redisUrl, "sub");
  await connectRedis(redisPub, "pub");
  await connectRedis(redisSub, "sub");
  // Once-a-minute loop lag / route latency / pool / Redis line; observation only, timers unref'd.
  if (processRunsAgentTurns) {
    startRuntimeMetrics({ pool: db, redis: redisPub });
    startAwesomicCloudTimer({ pool: db, awesomicUrl: config.awesomicUrl });
  }

  // 4. Create Event Store (persists events to PG)
  const eventStore = createEventStore(db);

  // 5. Create Sequence Generator (monotonic seq per run via Redis)
  const seqGenerator = createSeqGenerator(redisPub);

  // 6. Create Event Bus (Redis pub/sub + persistence)
  const eventBus = createEventBus(redisPub, redisSub, eventStore, seqGenerator);
  log.info("Event bus created");

  // 6b. Project-scoped Event Bus (ephemeral pub/sub for UI, no DB).
  //     Needs its OWN sub client because ioredis blocks regular ops on a
  //     subscribed connection — sharing redisSub with eventBus would
  //     route project channel messages into the run-events handler.
  const redisProjectSub = createRedisClient(config.redisUrl, "project-sub");
  await connectRedis(redisProjectSub, "project-sub");
  const projectEventBus = createProjectEventBus(redisPub, redisProjectSub);
  const redisUserSub = createRedisClient(config.redisUrl, "user-sub");
  await connectRedis(redisUserSub, "user-sub");
  const userEventBus = createUserEventBus(redisPub, redisUserSub);
  log.info("Project event bus created");

  const usageStore = createUsageStore(db);
  const costAggregator = createCostAggregator(usageStore);

  log.info("Booting v2 agent loop");

  // 10. Create Queue Manager (Redis-backed FIFO)
  const queueConfig = {
    // One shared Redis active set: the cap covers every worker's slots, not just this one's.
    global_max_active: config.queueGlobalMaxActive,
    poll_interval_ms: 1000,
  };
  const queueManager = createQueueManager(redisPub, queueConfig);
  log.info("Queue manager created");

  // 12a. AI billing: the local quota reader whenever BILLING_ENABLED, plus the
  // marketplace side when the integration channel is configured.
  const { createBillingComposition } = await import("@/billing/composition.ts");
  const { loadMarketplaceConfig } = await import("@/marketplace/config.ts");
  const billing = createBillingComposition(db, config, loadMarketplaceConfig());
  const { billingService, billingAccount } = billing;
  // One reader for every turn, so a billing-owner outage is waited on once per cooldown, not per turn.
  const accountCatalogReader = billingAccount
    ? createAccountCatalogReader(() => billingAccount.getCatalog())
    : undefined;

  // 12b. Runtime server stores are always constructed; billing and provisioning stay gated.
  const runtimeKnownSecrets = (): string[] =>
    [config.digitaloceanApiToken, config.stripeSecretKey, config.anthropicApiKey, config.openrouterApiKey].filter(
      (v): v is string => !!v,
    );
  const runtimeServerStore = createRuntimeServerStore(db, { operationLockPool: devServerOperationLockPool });
  const runtimeEventStore = createRuntimeEventStore(db, runtimeKnownSecrets);
  const runtimeTokenStore = createRuntimeTokenStore(db);
  const { role: runtimeRunnerRole, lane: cloudRunnerLane } = createCloudRunnerLaneBoot({
    config,
    pool: db,
    turnLockPool: runtimeTurnLockPool,
    serverStore: runtimeServerStore,
    tokenStore: runtimeTokenStore,
  });
  startupRunnerRole = runtimeRunnerRole;
  startupCloudRunnerLane = cloudRunnerLane;
  const runtimeRunnerTunnelBroker = runtimeRunnerRole.tunnelBroker;
  const runtimeRunnerTransport = runtimeRunnerRole.transport;
  const runtimeRunnerPreviewTunnel = runtimeRunnerRole.previewTunnel;
  let runtimeBillingService: ReturnType<typeof createRuntimeBillingService> | undefined;
  if (config.stripeSecretKey) {
    runtimeBillingService = createRuntimeBillingService({
      pool: db,
      serverStore: runtimeServerStore,
      eventStore: runtimeEventStore,
      tokenStore: runtimeTokenStore,
      config: { stripeSecretKey: config.stripeSecretKey },
    });
  }
  let runtimeProvisioningWorker: ReturnType<typeof createProvisioningWorker> | undefined;
  if (config.digitaloceanApiToken) {
    const doClient = createDigitalOceanClient({ token: config.digitaloceanApiToken });
    runtimeProvisioningWorker = createProvisioningWorker({
      doClient,
      serverStore: runtimeServerStore,
      eventStore: runtimeEventStore,
      tokenStore: runtimeTokenStore,
      config: {
        image: config.runtimeImageSlug,
        gatewayIps: config.runtimeGatewayIps,
        vpcUuid: config.runtimeVpcUuid,
        runnerBootstrap: config.runtimeControlPlaneUrl
          ? {
              controlPlaneUrl: config.runtimeControlPlaneUrl,
              workspaceRoot: "/workspace",
              appPreviewOrigin: "http://127.0.0.1:8080",
              runnerNetworkMode: config.runtimeRunnerNetworkMode,
            }
          : null,
      },
      onProvisionFailed: async (serverId) => {
        // Let a refund failure propagate — the worker surfaces it as a flagged
        // audit event (never silently swallow a paid-but-failed server, RFC).
        const s = await runtimeServerStore.getServer(serverId);
        if (s && runtimeBillingService) await runtimeBillingService.cancelAndRefund(s, "whole_payment");
      },
    });
    log.info("DigitalOcean runtime provisioning worker initialized");
  }

  // 11b. v2 agent loop: chat session store + in-memory event bus.
  const agentSessionStore = createAgentSessionStore(db);
  const webPushDeliveryStore = createWebPushDeliveryStore(db);
  const webPushSender = createWebPushSender({ config: config.webPush, store: webPushDeliveryStore });
  const nativePushTokenStore = createNativePushTokenStore(db);
  const oneSignalSender = createOneSignalSender({ config: config.oneSignal, appOrigin: config.publicAppUrl });
  const taskSettlementNotifier = createTaskSettlementNotifier({
    pool: db,
    redis: redisPub,
    config: config.webPush,
    publicAppUrl: config.publicAppUrl,
    sender: webPushSender,
    deliveryStore: webPushDeliveryStore,
    nativeSender: oneSignalSender,
    nativeTokenStore: nativePushTokenStore,
  });
  const taskAssignmentNotifier = createTaskAssignmentNotifier({
    pool: db,
    config: config.webPush,
    publicAppUrl: config.publicAppUrl,
    sender: webPushSender,
    deliveryStore: webPushDeliveryStore,
    nativeSender: oneSignalSender,
    nativeTokenStore: nativePushTokenStore,
  });
  const taskMentionNotifier = createTaskMentionNotifier({
    pool: db,
    redis: redisPub,
    config: config.webPush,
    publicAppUrl: config.publicAppUrl,
    sender: webPushSender,
    deliveryStore: webPushDeliveryStore,
    nativeSender: oneSignalSender,
    nativeTokenStore: nativePushTokenStore,
  });
  const notifyPushTerminalTransition = async (transition: {
    taskId: string;
    sessionId: string;
    outcome: "needs_input" | "failed" | "finished";
    transitionKey: string;
    settlementActivityAt: Date;
  }): Promise<void> => {
    taskSettlementNotifier.notifyTaskSettled(transition);
  };
  const handleCrashTerminalTransition = createCrashTerminalTransitionHandler({
    pool: db,
    notifyTaskSettled: taskSettlementNotifier.notifyTaskSettled,
  });
  const schedulingStore = createSchedulingStore(db);
  // Two workers overlap during a release, so live chat events and Stop presses cross
  // between them through Redis on this one subscriber connection.
  const redisChatSub = createRedisClient(config.redisUrl, "chat-sub");
  await connectRedis(redisChatSub, "chat-sub");
  const runSummaryWriter = createRunSummaryWriter(db, projectEventBus, Date.now, async (chatId) => {
    await publishChatUserEvent(db, redisPub, chatId, { type: "badges_stale", payload: {} });
  });
  const publishWorkItemChanged = createWorkItemChangedPublisher(db, redisPub);
  const workItemStageObserver = createWorkItemStageObserver(db, (id) => publishWorkItemChanged(id, "updated"));
  const chatEventBus = createChatEventBus({ pub: redisPub, sub: redisChatSub }, async (event) => {
    await Promise.all([runSummaryWriter.onPublish(event), workItemStageObserver(event)]);
  });
  const agentInterruptRegistry = createAgentInterruptRegistry();
  if (processRunsAgentTurns) await attachRemoteStopListener(redisChatSub, agentInterruptRegistry, log);
  // `run_agent` sub-agents run on the worker that owns the live turn; a call
  // that lands on the other worker (broker, release overlap) reaches it through Redis.
  const { registry: runAgentRegistry, caller: runAgentCaller } = processRunsAgentTurns
    ? await startRunAgentRelay({ subscriber: redisChatSub, publisher: redisPub, log })
    : { registry: createRunAgentTurnRegistry(), caller: undefined };
  const baseAgentQuestionRuntime = {
    pool: db,
    store: agentSessionStore,
    bus: chatEventBus,
    answerRegistry: createAgentQuestionAnswerRegistry(),
    eventRegistry: createAgentExternalEventRegistry(),
    publicAppUrl: config.publicAppUrl,
  };
  const agentQuestionRuntime = processRunsAgentTurns
    ? await withLiveTurnRelay(baseAgentQuestionRuntime, { subscriber: redisChatSub, publisher: redisPub, log })
    : baseAgentQuestionRuntime;
  const sessionBudgetGuard = createDurableSessionBudgetGuard(createPostgresSessionBudgetSource(db), {
    defaultBudgetUsd: config.sessionBudgetDefaultUsd,
    stepUsd: config.sessionBudgetStepUsd,
  });
  const agentMessageQueue = {
    enqueueAgentTurn: (payload: Parameters<AgentMessageQueue["enqueueAgentTurn"]>[0]) => {
      // HTTP remains live for health and observability, but no queued or
      // scheduled turn may cross the Vercel readiness boundary before it passes.
      if (!agentTurnStartupAdmission) throw new AgentTurnAdmissionStartingError();
      agentTurnStartupAdmission.assertCanEnqueue();
      // The HTTP-facing queue contract intentionally accepts a plain string for
      // routingReason; the worker contract narrows it to the persisted route enum.
      return enqueueAgentTurn(queueManager, payload as unknown as AgentTurnJobPayload);
    },
    findAcceptedAgentTurn: (payload: { taskId: string; messageId: string }) =>
      findAcceptedAgentTurn(queueManager, payload),
    findQueuedAgentTurn: (messageId: string) => findQueuedAgentTurn(queueManager, messageId),
  };
  const projectChatsDeliveryReconciler = createProjectChatsDeliveryReconciler({
    pool: db,
    queue: agentMessageQueue,
  });

  // Shared fire path for the cron daemon AND POST /scheduled-runs/:id/run-now.
  const scheduledTurnDeps: ScheduledTurnDeps = {
    pool: db,
    taskStore: createTaskStore(db),
    store: agentSessionStore,
    bus: chatEventBus,
    queue: agentMessageQueue,
    billingService,
  };
  const scheduledRunFire: ScheduledRunFire = async (schedule) => {
    const fired = await schedulingStore.recordManualFire(schedule.id, new Date());
    if (!fired) return { status: "duplicate", executionId: null };
    const dispatched = await dispatchClaimedFire(scheduledTurnDeps, schedulingStore, fired);
    // Recorded as skipped; the person pressing Run now gets the 402 the UI already reads.
    if (dispatched.status === "no_plan") throw dispatched.refusal;
    return { status: dispatched.status, executionId: fired.executionId };
  };
  log.info("v2 agent session store + chat event bus created");

  // Construct the monitor before the server captures admission, but do not
  // start its paid probe until health/signal shutdown are already available.
  if (config.useVercelSandbox) {
    const snapshotId = configuredVercelSnapshotId;
    if (!snapshotId) throw new Error("Vercel sandbox startup readiness requires a configured snapshot");
    startupVercelReadiness = createVercelStartupReadinessMonitor({
      backend: new VercelSandboxBackend(),
      emit: (event) => logVercelStartupReadinessEvent(log, event),
      snapshotId,
    });
  }

  const cursorIssuerLifecycleStore = createCursorIssuerLifecycleStore(db);
  let cursorIssuerLifecycleReady = false;
  const cursorIssuerProxyAuthority = {
    ...cursorIssuerLifecycleStore,
    isSandboxIssuerActive: (input: Parameters<typeof cursorIssuerLifecycleStore.isSandboxIssuerActive>[0]) => {
      if (!cursorIssuerLifecycleReady) throw new Error("Cursor issuer startup reconciliation is incomplete");
      return cursorIssuerLifecycleStore.isSandboxIssuerActive(input);
    },
  };
  const cursorIssuerReconciler = createCursorIssuerReconciler(cursorIssuerLifecycleStore);

  // Client custom domains need their hostname registered on the Cloudflare zone
  // that fronts Studio; without both settings the Domains routes refuse to add one.
  const customHostnames =
    config.cloudflareSaasApiToken && config.cloudflareSaasZoneId
      ? createCloudflareCustomHostnames({
          apiToken: config.cloudflareSaasApiToken,
          zoneId: config.cloudflareSaasZoneId,
        })
      : null;
  if (!customHostnames) {
    log.warn("custom domains unavailable: set CLOUDFLARE_SAAS_API_TOKEN and CLOUDFLARE_SAAS_ZONE_ID");
  }
  // A project's runtime decides whether its VM has an in-app browser and how its Drive is reached.
  const projectRuntimeBackendKind = async (projectId: string) => {
    const selected = selectRuntimeBackendKind({
      activeAttachment: await runtimeServerStore.getActiveProjectAttachmentWithServer(projectId),
      useVercelSandbox: config.useVercelSandbox,
      projectTarget: await readProjectRuntimeTarget(db, projectId),
    });
    // Runner-assigned projects stay off the Drive even while unavailable; the request path reports the refusal.
    return typeof selected === "string" ? selected : "host";
  };
  const workerBrowser = createWorkerBrowser({
    pool: db,
    lockPool: { connect: async () => (await runtimeTurnLockPool.connect()) as unknown as RuntimeTurnLockClient },
    projectEventBus,
    runtimeBackendKind: projectRuntimeBackendKind,
  });
  let projectRuntimeMove: ProjectRuntimeMove | null = null;
  // Whoever owns the tunnel broker (hub or single worker) restores persisted sleep fences before any endpoint can accept a reconnect.
  await cloudRunnerLane.restoreSleepFences();

  // 12. Create HTTP Server (API gateway)
  const server = createServer({
    browser: workerBrowser.server,
    runsAgentTurns: processRunsAgentTurns,
    pool: db,
    devServerOperationLockPool,
    runtimeTurnLockPool,
    redis: redisPub,
    eventBus,
    eventStore,
    projectEventBus,
    userEventBus,
    queueManager,
    port: config.port,
    costAggregator,
    compactSummaryModel: config.compactSummaryModel,
    requireAuth: config.requireAuth,
    corsOrigins: config.corsOrigins,
    ...billing,
    audioTranscriptionUsageStore: usageStore,
    billingEnabled: config.billingEnabled,
    agentSessionStore,
    chatEventBus,
    agentMessageQueue,
    taskAssignmentNotifier,
    agentMessageTitleHook: createTitleRegenTrigger({
      pool: db,
      bus: chatEventBus,
      notifyChatsChanged: (projectId) =>
        publishProjectEvent(redisPub, projectId, { type: PROJECT_CHATS_CHANGED_EVENT_TYPE, payload: {} }),
    }),
    agentMessageMentionHook: taskMentionNotifier.notifyTaskMentions,
    chatMessageNotifier: taskMentionNotifier.notifyChatMessage,
    agentInterruptRegistry,
    agentQuestionRuntime,
    runAgentCaller,
    sessionBudgetGuard,
    schedulingService: schedulingStore,
    scheduledRunFire,
    acquireHostProviderAuthLease: acquireProviderConnectionAuthLease,
    runtimeServerStore,
    customHostnames,
    runtimeServersEnabled: config.runtimeServersEnabled,
    runtimeEventStore,
    runtimeTokenStore,
    cursorIssuerLifecycleStore: cursorIssuerProxyAuthority,
    runtimeRunnerTransport,
    runtimeAppStatusTimeoutMs: config.runtimeAppStatusTimeoutMs,
    runtimeRunnerTunnelBroker,
    runtimeRunnerPreviewTunnel,
    retireCloudRunnerServer: cloudRunnerLane.retireServer,
    retireCloudRunnerProjectRunners: cloudRunnerLane.retireProjectRunners,
    wakeProjectRuntime: cloudRunnerLane.wakeProjectRuntime,
    projectRuntimeMove: () => projectRuntimeMove,
    runtimeBillingService,
    runtimeProvisioningWorker,
    runtimeAdmissionReady: () => agentTurnStartupAdmission?.isReady() ?? false,
    isShuttingDown: () => isShuttingDown,
    stripeRuntimeWebhookSecret: config.stripeRuntimeWebhookSecret ?? undefined,
    installState: await prepareInstallState({ pool: db, publicAppUrl: config.publicAppUrl }),
  });
  startupServer = server;
  if (!processRunsAgentTurns) {
    try {
      runtimeRunnerRole.startHubListener();
    } catch (error) {
      await server.stop();
      startupServer = null;
      throw error;
    }
    log.info("Runner hub internal server listening", { port: config.runnerHubInternalPort });
  }
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  log.info("HTTP server listening", { port: config.port });
  log.info(`scripted_turns_enabled=${scriptedTurnsEnabled(process.env)}`);
  log.info(`cursor_fake_broker_enabled=${cursorFakeBrokerEnabled(process.env)}`);

  cloudRunnerLane.start();
  if (!processRunsAgentTurns) {
    log.info("Runner hub ready; agent-turn and background worker lanes are disabled");
    return;
  }

  const jobOwnershipSession = await openJobOwnershipSession(config.databaseUrl, (reason) => {
    log.error("job ownership lock session lost; exiting so running turns are recovered", { reason });
    process.exit(1);
  });
  const jobOwnership = jobOwnershipSession.lock;

  startupVercelReadiness?.start();

  // Runtime provisioning daemon — gated OFF by default (creates billable Droplets).
  let stopProvisioningDaemon: (() => void) | undefined;
  let provisioningReaperDaemon: ProvisioningReaperDaemon | null = null;
  if (config.runtimeServersEnabled && runtimeProvisioningWorker) {
    stopProvisioningDaemon = startProvisioningDaemon({
      serverStore: runtimeServerStore,
      worker: runtimeProvisioningWorker,
    });
    // Separate, slower-interval sweep: a crashed provision can leave a real,
    // billable Droplet with no finalized runtime_servers row (RFC Control
    // Plane requirement). Piggybacking this on the 10s provisioning tick above
    // would conflate a network-heavy tag-list sweep with a latency-sensitive
    // one, so it runs on its own hourly cadence (see provisioning-reaper-daemon.ts).
    provisioningReaperDaemon = createProvisioningReaperDaemon(
      runtimeProvisioningWorker,
      () => config.runtimeServersEnabled,
    );
    provisioningReaperDaemon.start();
  }

  const runtimeUsageSweepDaemon = createRuntimeUsageSweepDaemon({
    pool: db,
    isEnabled: () => config.runtimeServersEnabled,
  });
  runtimeUsageSweepDaemon.start();

  // Reconcile broker-observed sbx_ LLM usage that turn billing did not settle.
  const sandboxUsageSweepDaemon = createSandboxUsageSweepDaemon({
    pool: db,
    isEnabled: () => config.useVercelSandbox,
  });
  sandboxUsageSweepDaemon.start();

  // 12c-ter. Project Drive storage billing — one usage row per project per
  // closed UTC day from the Drive's last used-bytes sample, at Vercel's raw
  // price. Safe on every worker: the sweep holds an advisory lock.
  const driveStorageSweepDaemon = createDriveStorageSweepDaemon({ pool: db });
  driveStorageSweepDaemon.start();

  // 12c-ter-bis. Courtesy trials (Admin → Billing ops): Studio renews each grant's monthly budget
  // and ends it at its end date, since no Marketplace snapshot ever does. Safe on every worker: an
  // advisory lock and a per-team lock.
  const courtesyRenewalDaemon = createCourtesyRenewalDaemon({ pool: db });
  courtesyRenewalDaemon.start();

  // 12c-quater. Admin users table — every person's first and last action cached, and
  // (with the Marketplace) their Marketplace plans mirrored, at start and every 15
  // minutes; and (with the ChatGPT Ads Conversions API) the new-account leads not yet
  // delivered resent. Safe on every worker: advisory locks and row claims.
  const accountFactsSweepDaemon = createAccountFactsSweepDaemon({
    pool: db,
    marketplaceConfig: loadMarketplaceConfig(),
    openAiAdsConfig: loadOpenAiAdsConfig(process.env, config.publicAppUrl),
    adConversionsConfig: loadAdConversionsConfig(process.env),
  });
  accountFactsSweepDaemon.start();

  // Studio-funded provider spend is checked at start and every 15 minutes. The
  // settings live in Postgres so Finance can update a balance without a deploy.
  const providerCreditRunwayDaemon = createProviderCreditRunwayDaemon(db);
  providerCreditRunwayDaemon.start();

  // 12d. Cursor usage reconciliation — pulls Cursor Admin API spend into the
  // cursor_usage_events ledger and applies the native monthly cap. No-op unless
  // CURSOR_ADMIN_API_KEY is set; isEnabled also requires the provider flag.
  let cursorUsageSweepDaemon: CursorUsageSweepDaemon | null = null;
  if (config.cursorAdminApiKey) {
    cursorUsageSweepDaemon = createCursorUsageSweepDaemon({
      pool: db,
      client: createCursorAdminClient({ apiKey: config.cursorAdminApiKey }),
      isEnabled: () => config.cursorProviderEnabled && Boolean(config.cursorAdminApiKey),
      serviceEmail: config.cursorServiceEmail,
      monthlyCapUsd: config.cursorMonthlyCapUsd,
    });
    cursorUsageSweepDaemon.start();
  }

  // 12e. Connected-app usage reconciliation — daily (and shortly after start),
  // bills charged Composio executions settlement never saw and checks drift and
  // app health. Null without COMPOSIO_API_KEY; safe on every worker (advisory lock).
  const appUsageReconciler = createConfiguredAppUsageReconciler({ pool: db, redis: redisPub }, config);
  appUsageReconciler?.start();
  // 12f. Apps catalog sync — Composio's toolkit list into app_catalog at
  // boot and daily; only when COMPOSIO_API_KEY is set. Advisory-locked.
  const appCatalogSyncDaemon = startConfiguredAppCatalogSync(db, config);

  const runtimeHealthWatchdog = createRuntimeHealthWatchdog({
    serverStore: runtimeServerStore,
    eventStore: runtimeEventStore,
    isEnabled: () => config.runtimeServersEnabled,
  });
  runtimeHealthWatchdog.start();

  const providerSubscriptionStore = createProviderSubscriptionStore(db);
  const providerAuthRuntimeStore = createProviderAuthRuntimeStore(db);
  const providerAuthRuntime = createProviderAuthRuntime({
    selectionResolver: createProviderAuthSelectionResolver({
      pool: db,
      store: providerSubscriptionStore,
      flags: providerSubscriptionFlags,
      metrics: providerAuthSelectionMetrics,
      loadToggles: async (userId) => {
        const result = await db.query<{ agent_model_toggles: unknown }>(
          `SELECT agent_model_toggles FROM users WHERE id = $1`,
          [userId],
        );
        return parseStoredAgentModelToggles(result.rows[0]?.agent_model_toggles ?? { providers: {}, models: {} });
      },
    }),
    runtimeStore: providerAuthRuntimeStore,
    materializer: createProviderCredentialMaterializer(),
    claudeUsageSnapshots: createClaudeUsageSnapshotStore(redisPub),
    codexLock: createCodexAccountLock(redisPub, {
      workerId: jobOwnershipSession.workerId,
      ...createCodexAccountLockProbes(db),
    }),
  });
  // 13. Start the v2 worker; resolvePrompt reloads the user message persisted before enqueueing.
  // Bind every Files writer, turn, lifecycle, and browser lease to the project's Drive.
  const projectDrive = withBrowserVmLeases(
    createProjectDriveRuntime({
      pool: db,
      lockPool: { connect: async () => (await runtimeTurnLockPool.connect()) as unknown as RuntimeTurnLockClient },
      projectEvents: projectEventBus,
      proxyOrigin: config.sandboxProxyPublicBaseUrl ?? "",
      runtimeBackendKind: projectRuntimeBackendKind,
    }),
    workerBrowser,
  );
  projectRuntimeMove = composeProjectRuntimeMove({ pool: db, runtimeTurnLockPool, projectDrive, cloudRunnerLane });
  const agentWorker = createAgentWorker({
    browserTabs: workerBrowser.toolRuntime,
    projectDrive,
    queue: queueManager,
    store: agentSessionStore,
    bus: chatEventBus,
    interruptRegistry: agentInterruptRegistry,
    jobOwnership,
    externalEventRegistry: agentQuestionRuntime.eventRegistry,
    runAgentRegistry,
    runAgentCaller,
    instantRead: createInstantReadRunner({
      pool: db,
      bus: chatEventBus,
      costAggregator,
    }),
    questionRuntime: agentQuestionRuntime,
    scheduleRuntime: { pool: db, service: schedulingStore },
    trendsSubmitRuntime: server.trendsSubmitRuntime,
    projectChatsRuntime: {
      pool: db,
      store: agentSessionStore,
      queue: agentMessageQueue,
      bus: chatEventBus,
      notifyChatsChanged: (projectId) =>
        publishProjectEvent(redisPub, projectId, { type: PROJECT_CHATS_CHANGED_EVENT_TYPE, payload: {} }),
    },
    // Connected apps for the host Claude lane (sandboxed turns reach them via the API's broker).
    appsRuntime: createHostAppsRuntime({ pool: db, redis: redisPub, billingService }, config) ?? undefined,
    costAggregator,
    // Media billing authority: the /proxy/openrouter broker writes what the
    // upstream actually charged, and the turn settles it from here.
    brokeredMediaLedger: createBrokeredMediaLedger(redisPub),
    // Pre-acquire quota re-check before provisioning a (post-paid) sandbox.
    // Undefined when billing is disabled, leaving the enqueue gate as the check.
    checkQuota: billingService?.checkQuota,
    pool: db,
    commitTurnProviderReply: (input) => commitCompletedTurnProviderReply({ pool: db, ...input }),
    runtimeTurnLockPool: runtimeTurnLockPool ?? undefined,
    appRuntimeOperationLockPool: devServerOperationLockPool,
    providerAuthRuntime,
    retirePersistentRuntimeAfterCredentialReleaseFailure: createProviderAuthRuntimeRetirer({
      serverStore: runtimeServerStore,
      persistCloudRunnerRetirementRequest: (serverId, reason) =>
        persistCloudRunnerRetirementRequest(db, serverId, reason),
      provisioningWorker: runtimeProvisioningWorker,
      retireCloudRunnerServer: cloudRunnerLane.retireServer,
    }),
    hostPersonalAuthSingleWorkerAttested: providerSubscriptionHostSingleWorkerModeAttested,
    runtimeServerStore,
    runtimeEventStore,
    runtimeTokenStore,
    runtimeRunnerTransport,
    cursorIssuerLifecycleStore,
    evictCursorJwtIssuer: server.closeCursorJwtIssuer,
    onPushTerminalTransition: handleCrashTerminalTransition,
    unknownJobStrategy: "ack",
    // Spawn `workerConcurrency` consumer loops so agent turns actually run in
    // parallel up to the configured limit. The queue's `global_max_active`
    // (above) is this times WORKER_REPLICAS: every worker's loops share one
    // Redis active set. SAFETY: N concurrent turns means N
    // SDK subprocesses + N DB query streams. Validate Anthropic rate-limit
    // budget, postgres max_connections (perWorkerConnectionReserve in
    // db/pool.ts), and memory headroom before raising WORKER_CONCURRENCY; ramp
    // from a low value rather than jumping to the maximum.
    concurrency: config.workerConcurrency,
    maxConsecutiveTurnFailures: config.maxConsecutiveTurnFailures,
    maxSessionTurns: config.maxSessionTurns,
    turnIdleTimeoutMs: config.agentTurnIdleTimeoutMs,
    autoCompactWindowFraction: config.agentAutoCompactWindowFraction,
    compactSummaryModel: config.compactSummaryModel,
    sessionCostWarnUsd: config.sessionCostWarnUsd,
    sessionCostHardUsd: config.sessionCostHardUsd,
    sessionBudgetGuard,
    syncTaskStatus: ({ taskId, sessionStatus }) => syncTaskStatusFromSession(db, taskId, sessionStatus),
    async requestBudgetDecision({ sessionId, taskId, snapshot }) {
      // Reuse a budget card only while it can still be answered: one a newer
      // user turn made stale stays `pending` but its answer is refused, so
      // parking the chat on it would leave nothing to click (#2988).
      const pendingQuestions = await listAnswerablePending(db, sessionId);
      if (pendingQuestions.some(isSessionBudgetQuestion)) {
        await agentSessionStore.setStatus(sessionId, "awaiting_user");
        return;
      }
      await createQuestion(agentQuestionRuntime, {
        sessionId,
        taskId,
        ...buildBudgetDecisionQuestion(snapshot),
      });
    },
    async resolvePrompt({ messageId, sessionId, taskId }) {
      const promptContext = { messageId, sessionId, taskId };
      const r = await db.query<{
        message_type: string;
        content: Record<string, unknown> | string;
        question: string | null;
      }>(
        `SELECT am.message_type, am.content, q.question
           FROM agent_messages am
           LEFT JOIN pending_agent_questions q ON q.answered_message_id = am.id
          WHERE am.id = $1`,
        [messageId],
      );
      const row = r.rows[0];
      const raw = row?.content;
      if (!raw) return requireResolvedAgentPrompt({ prompt: "", attachmentCount: 0, ...promptContext });
      const parsed = typeof raw === "string" ? (JSON.parse(raw) as Record<string, unknown>) : raw;
      if (row?.message_type === "agent_answer") {
        const selectedOptions = Array.isArray(parsed.selectedOptions)
          ? parsed.selectedOptions
              .map((option) =>
                option && typeof option === "object" && typeof (option as { label?: unknown }).label === "string"
                  ? (option as { label: string }).label
                  : null,
              )
              .filter((value): value is string => Boolean(value))
          : [];
        return formatAnswerTurnPrompt({
          question: row.question,
          selectedLabels: selectedOptions,
          freeText: typeof parsed.freeText === "string" ? parsed.freeText : null,
        });
      }
      const text = (parsed as { text?: unknown }).text;
      return typeof text === "string"
        ? text
        : requireResolvedAgentPrompt({ prompt: "", attachmentCount: 0, ...promptContext });
    },
    async resolvePromptAttachments({ messageId, sessionId }) {
      const r = await db.query<{
        content: Record<string, unknown> | string;
        project_id: string | null;
      }>(
        `SELECT am.content, task.project_id::text
           FROM agent_messages am
           JOIN agent_sessions session ON session.id = am.session_id
           JOIN tasks task ON task.id = session.task_id
          WHERE am.id = $1 AND am.session_id = $2`,
        [messageId, sessionId],
      );
      const raw = r.rows[0]?.content;
      if (!raw) return [];
      const parsed = typeof raw === "string" ? (JSON.parse(raw) as Record<string, unknown>) : raw;
      const persisted = extractPromptAttachments(parsed);
      if (persisted.length === 0) return [];
      const resolved = await resolveDurablePromptAttachments(db, {
        projectId: r.rows[0]?.project_id ?? null,
        binding: { sessionId, messageId },
        attachments: persisted.map((attachment) => ({
          type: attachment.type,
          fileId: attachment.fileId,
          ...(attachment.insertAt === undefined ? {} : { insertAt: attachment.insertAt }),
          ...(attachment.type === "image" && attachment.mask ? { mask: { fileId: attachment.mask.fileId } } : {}),
        })),
      });
      await db.query(
        `UPDATE agent_messages
            SET content = jsonb_set(content, '{attachments}', $3::jsonb, true)
          WHERE id = $1 AND session_id = $2`,
        [messageId, sessionId, JSON.stringify(resolved)],
      );
      return resolved;
    },
    async resolvePromptUserProfile({ messageId, sessionId, taskId }) {
      return loadAgentUserProfileContext(
        db,
        { messageId, sessionId, taskId },
        billingService
          ? (subject) =>
              loadAgentAccountContext(
                { getCurrentSubscription: billingService.getCurrentSubscription, readCatalog: accountCatalogReader },
                subject,
              )
          : undefined,
      );
    },
    async resolvePromptVideoContext({ messageId }) {
      const r = await db.query<{
        content: Record<string, unknown> | string;
      }>(
        `SELECT content
           FROM agent_messages
          WHERE id = $1`,
        [messageId],
      );
      const raw = r.rows[0]?.content;
      if (!raw) return null;
      const parsed = typeof raw === "string" ? (JSON.parse(raw) as Record<string, unknown>) : raw;
      return extractPromptVideoContext(parsed);
    },
    async resolvePromptArtifactContext({ messageId }) {
      const r = await db.query<{
        content: Record<string, unknown> | string;
      }>(
        `SELECT content
           FROM agent_messages
          WHERE id = $1`,
        [messageId],
      );
      const raw = r.rows[0]?.content;
      if (!raw) return null;
      const parsed = typeof raw === "string" ? (JSON.parse(raw) as Record<string, unknown>) : raw;
      return extractPromptArtifactContext(parsed);
    },
    async onSuccessfulTurn({
      session,
      payload,
      chatContextRoot,
      generatedVideos,
      touchedFiles,
      timingMarks,
      workspacePullNotice,
      saveFence,
    }) {
      return persistSuccessfulAgentTurn(
        db,
        projectEventBus,
        session,
        payload,
        chatContextRoot,
        generatedVideos,
        touchedFiles,
        timingMarks,
        workspacePullNotice,
        saveFence,
      );
    },
    async onFailedTurnWorkspaceWrites({ session, payload, touchedFiles, timingMarks, saveFence }) {
      const sync = await persistFailedTurnWorkspaceWrites(db, projectEventBus, {
        taskId: payload.taskId,
        sessionId: session.id,
        cwdPath: session.cwd_path,
        touchedFiles,
        timingMarks,
        saveFence,
      });
      if (!sync) return null;
      log.info("failed agent turn workspace writes persisted", {
        task_id: payload.taskId,
        session_id: session.id,
        files_synced: sync.synced,
        files_skipped: sync.skipped,
        files_skipped_by_path: sync.skippedFiles?.slice(0, 50) ?? [],
      });
      return sync;
    },
    async onSettlementRecoveryWorkspace({ session, payload, touchedFiles, mode, timingMarks }) {
      if (mode === "failed") {
        return persistFailedTurnWorkspaceWrites(db, projectEventBus, {
          taskId: payload.taskId,
          sessionId: session.id,
          cwdPath: session.cwd_path,
          touchedFiles,
          timingMarks,
        });
      }
      // Settlement-only recovery already owns the exact durable manifest. Do
      // not rediscover the whole root through finalizeArtifacts: that can pull
      // unrelated files into this turn and would re-run non-settlement side
      // effects after a host crash.
      return syncWorkspaceToProjectFilesAndPublishReady(
        db,
        {
          taskId: payload.taskId,
          sessionId: session.id,
          cwdPath: session.cwd_path,
          sourceKind: "agent_write",
          touchedFiles,
          allowEmpty: true,
          autoPublishSites: true,
          timingMarks,
        },
        projectEventBus,
      );
    },
    // Write the real per-turn cost/token snapshot back to the scheduled-run
    // execution row (the daemon fire-and-forgot it; cost only exists here).
    async onTurnSettled({ session, payload, usage, terminalStatus, failed, pushTransition, error }) {
      if (!failed && session.purpose !== "human_briefing") {
        // What the turn made (site, deck, image, ...) becomes a result card under the reply; fail-soft.
        // A moment later a fast model adds the "what next" buttons to that card.
        void recordTurnResultAndNextSteps(
          { pool: db, bus: chatEventBus, apiKey: config.anthropicApiKey },
          { sessionId: session.id, terminalStatus, turnMessageId: payload.messageId },
        );
        // A reply that closes a long stretch of chat gets a tiny recap; fire-and-forget and fail-soft.
        void maybeRecordChatRecap(
          { pool: db, bus: chatEventBus, apiKey: config.anthropicApiKey },
          { taskId: payload.taskId, sessionId: session.id },
        );
      }
      if (session.purpose === "human_briefing") {
        // Fails open: the reply is already saved, and a reload still shows it.
        await announceBriefTurnSettled(db, projectEventBus, payload.taskId).catch((announceError) =>
          log.warn("brief turn announcement failed", {
            task_id: payload.taskId,
            error: announceError instanceof Error ? announceError.message : String(announceError),
          }),
        );
      }
      if (payload.scheduledRunExecutionId) {
        await schedulingStore.completeExecution(payload.scheduledRunExecutionId, {
          status: failed ? "failed" : "succeeded",
          costUsd: usage?.costUsd ?? 0,
          inputTokens: usage?.inputTokens ?? 0,
          outputTokens: usage?.outputTokens ?? 0,
          model: usage?.model ?? payload.model ?? null,
          effectiveProvider: payload.scheduledRunExecutionProvider ?? null,
          effectiveModel: usage?.model ?? payload.model ?? null,
          costAttribution: payload.scheduledRunExecutionProvider === "cursor" ? "globally_reconciled" : null,
          reasoningEffort: payload.reasoningEffort ?? null,
          error: error ?? null,
        });
      }
      if (pushTransition.flipped) await notifyPushTerminalTransition(pushTransition);
    },
  });
  // The admin VM tab's last hour of chat load beside those metrics, plus this
  // worker's share in Redis so the tab sees every worker; timer unref'd.
  startCapacityHistory({
    pool: db,
    redis: redisPub,
    slots: config.workerConcurrency,
    running: () => agentWorker.inFlightTurns,
  });
  agentTurnStartupAdmission = createAgentTurnStartupAdmission({
    isShuttingDown: () => isShuttingDown,
    isEnqueueClosed: () => agentTurnAdmissionClosed,
    readiness: startupVercelReadiness,
    startWorker: () => {
      agentWorker.start();
      if (config.useVercelSandbox) {
        void agentWorker
          .rearmProjectVmIdleTimers()
          .catch((error: unknown) => log.warn("project VM idle timers were not re-armed", { error: String(error) }));
      }
    },
  });
  // 12c-pre. Requeue jobs that the previous worker dequeued but never
  // ack/nack'd — SIGKILL / OOM / docker recreate between SADD active_set
  // and ack leaves them stranded there forever, because dequeue() only
  // reads from queue:pending. Must run BEFORE recoverOrphanedAgentSessions:
  // that sweep treats any pending or active queue job as a "backing entry"
  // and skips the session, so without this step the orphan check would
  // mis-classify these as healthy and leave the row `running` forever.
  // The other slot may still be running its turns during a release: a running job is only
  // requeued when no live process holds its ownership lock. Repeats every minute, because the
  // draining worker can leave jobs behind long after this worker booted.
  try {
    await recoverStaleQueueEntries(queueManager, db);
  } catch (err) {
    log.error("queue stale-entry recovery failed; continuing boot", { error: String(err) });
  }
  const staleQueueRecovery = startStaleQueueRecovery(() => recoverStaleQueueEntries(queueManager, db), log);

  // 12c. Recover agent_sessions stuck in `running` because a deploy /
  // SIGKILL killed the SDK subprocess mid-turn. Must run BEFORE
  // agentWorker.start() so a freshly-claimed turn isn't mistaken for
  // an orphan. See agent/orphan-session-recovery.ts for rationale.
  try {
    await recoverOrphanedAgentSessions({
      pool: db,
      redis: redisPub,
      bus: chatEventBus,
      onPushTerminalTransition: handleCrashTerminalTransition,
    });
  } catch (err) {
    log.error("orphan agent-session recovery failed; continuing boot", { error: String(err) });
  }

  // Health remains live when the finite paid-probe circuit opens. Agent turns
  // are still denied by assertReady until a probe passes or an operator resets
  // the monitor/restarts this worker; bootstrap must not hang invisibly.
  if (startupVercelReadiness) log.info("Vercel snapshot readiness is asynchronously gating agent admission");

  await cursorIssuerReconciler.reconcileStartup();
  cursorIssuerLifecycleReady = true;
  cursorIssuerReconciler.start();
  void (async () => {
    try {
      if (await agentTurnStartupAdmission.startWhenReady())
        log.info("v2 agent worker started", { concurrency: config.workerConcurrency });
    } catch (error) {
      if (!isShuttingDown) log.error("v2 agent worker admission remains closed", { error: formatErrorChain(error) });
    }
  })();

  // 12d. Periodic watchdog for orphaned agent sessions. The boot-time
  // sweep above only catches sessions stranded across restarts; the
  // SDK subprocess can also die mid-turn without a worker restart
  // (OOM, panic, network hang) and leave the row stuck `running`.
  // 5-min cadence + 5-min idle grace (long image generations can have
  // multi-minute gaps between tool_use / tool_result envelopes).
  const orphanSessionRecoveryDaemon: OrphanSessionRecoveryDaemon = createOrphanSessionRecoveryDaemon({
    pool: db,
    redis: redisPub,
    bus: chatEventBus,
    onPushTerminalTransition: handleCrashTerminalTransition,
  });
  orphanSessionRecoveryDaemon.start();

  // 13a. Start URL-import crawl worker (separate concurrency lane).
  // anthropicApiKey enables LLM-backed DESIGN.md generation; without it,
  // the worker falls back to a template-only builder (loses palette
  // semantics — see lib/url-import/llm-design-md.ts).
  const crawlWorker = startCrawlWorker({
    pool: db,
    redis: redisPub,
    concurrency: Math.max(1, Number(process.env.CRAWL_CONCURRENCY ?? 2)),
    anthropicApiKey: () => serverProviderKey("anthropic"),
  });
  log.info("Crawl worker started");

  // 13b. Figma parse worker (§63) — decodes `.fig` uploads into a navigable
  // index + extracted assets. Own concurrency lane so a large decode never
  // starves agent turns; state lives in project_files.metadata (no table).
  const figParseWorker = startFigParseWorker({
    pool: db,
    redis: redisPub,
    concurrency: Math.max(1, Number(process.env.FIG_PARSE_CONCURRENCY ?? 2)),
  });
  const uploadChunkWorker = startUploadChunkWorker({ pool: db });
  log.info("Figma parse worker started");

  // 14. Video-generation worker — own concurrency lane, polls
  // video_generation_jobs, processes image/video/export. Restart-resumes
  // `polling` jobs from their persisted provider_job_id.
  // MOCK_VIDEO_PROVIDER=1 swaps in deterministic in-process clients so
  // Playwright e2e exercises the worker without OpenRouter credits.
  const useMockVideoProvider = shouldUseMockProvider();
  const videoGenerationWorker = startVideoGenerationWorker({
    pool: db,
    redis: redisPub,
    openrouterApiKey: () => serverProviderKey("openrouter"),
    anthropicApiKey: () => serverProviderKey("anthropic"),
    imageGenModel: config.imageGenModel,
    videoGenModel: config.videoGenModel,
    // Per process: ceil(2 / N) by default, so the fleet runs max(2, N) video
    // jobs at once (2N while a release drains); no fleet-wide limit yet.
    concurrency: parseBoundedPositiveInt(
      process.env.VIDEO_GEN_CONCURRENCY,
      defaultVideoGenConcurrency(config.workerReplicas),
      8,
    ),
    ...(useMockVideoProvider
      ? {
          imageClient: createMockImageClient(),
          videoClient: createMockVideoClient(),
          reviewClient: createMockReviewClient(),
          ffmpegRunner: createMockFfmpegRunner(),
        }
      : {}),
  });
  log.info("Video generation worker started", { mock_video_provider: useMockVideoProvider });

  // 14. Orphan-imports sweep — Feature 08, PR2 D9. Cleans up `imports`
  // rows stuck at status='pending' for >2h (abandoned uploads, killed
  // capture pipeline) and their blob dirs.
  const orphanImportsSweep = createOrphanSweepDaemon(db);
  orphanImportsSweep.start();

  // 14a. Marketplace customer migration, case 1: customers without a Studio account get one in
  // their company's team. Runs once in the background after a deploy, reports to Sentry, and stops
  // for good after a full pass with no failure. Off unless MARKETPLACE_CUSTOMER_MIGRATION_ENABLED is
  // "true": it writes real accounts, so no stack runs it just because MARKETPLACE_* is set.
  const marketplaceMigrationConfig = customerMigrationConfig(process.env);
  log.info("Marketplace customer migration", { enabled: marketplaceMigrationConfig !== null });
  const marketplaceCustomerMigration = marketplaceMigrationConfig
    ? startMarketplaceCustomerMigration(db, redisPub, marketplaceMigrationConfig, {
        projectEvents: projectEventBus,
        browser: workerBrowser.runtime.service,
      })
    : null;

  // 14b. Sandbox reaper daemon. No-op unless USE_VERCEL_SANDBOX=true. Sweeps
  // orphaned (deleted-task) + idle one-shot chat microVMs hourly so a missed
  // inline destroy never leaks snapshot storage cost — a prod feature must not
  // depend on a human remembering a cron. scripts/sandbox-reap.ts stays the
  // manual/dry-run entry.
  // Broker spend-ledger reaper shares this sandbox sweep cadence (redisPub is in
  // scope here, unlike the pool-only usage sweep). Stateless store — a fresh
  // instance reaps the same Redis keys the server's gate writes.
  const sandboxSpendReapStore = new SpendReservationStore(redisPub);
  const sandboxReaperDaemon = createSandboxReaperDaemon(db, {
    appRuntime: {
      idleStopMs: CHAT_SANDBOX_IDLE_DESTROY_MS,
      withLock: (taskId, operation) => withVercelAppTaskLock({ pool: devServerOperationLockPool, taskId, operation }),
    },
    reapSpend: () => sandboxSpendReapStore.reapAll(),
    projectVmReapPass: () =>
      runProjectVmReapPass(
        defaultProjectVmReaperDeps({
          query: (sql, params) => db.query(sql, params) as never,
          connect: async () => (await runtimeTurnLockPool.connect()) as unknown as RuntimeTurnLockClient,
        }),
        Date.now(),
      ),
  });
  sandboxReaperDaemon.start();

  // 14c. Artifacts GC daemon — reconciles orphan artifact/checkpoint dirs
  // against the DB and prunes idle-task checkpoints by age. Same rationale as
  // the sandbox reaper: prod disk hygiene must not depend on a human running
  // scripts/prune-checkpoints.ts (prod hit 90% again 2026-07-04). Default ON;
  // ARTIFACT_GC_ENABLED=false disables it.
  const artifactsGcDaemon = config.artifactGcEnabled
    ? createArtifactsGcDaemon(db, {
        intervalMs: config.artifactGcIntervalMs,
        idleDays: config.checkpointIdleDays,
        idleKeep: config.checkpointIdleKeep,
      })
    : null;
  if (artifactsGcDaemon) {
    artifactsGcDaemon.start();
  } else {
    log.info("artifacts GC daemon disabled (ARTIFACT_GC_ENABLED=false)");
  }

  // 14d. Storage sweep daemon. Default-OFF; the checkpoint-retention rule is
  // the first pluggable cleanup rule. Later storage sweeps should register one
  // rule here and keep their logic in their own module.
  const storageSweepDaemon = createStorageSweepDaemon({
    rules: [
      createCheckpointRetentionRule(db, {
        maxUserAgeDays: config.checkpointMaxAgeDays,
      }),
    ],
    intervalMs: config.storageSweepIntervalMs,
    isEnabled: () => config.storageSweepEnabled,
  });
  storageSweepDaemon.start();

  // 15. Scheduled-runs cron daemon. Default-OFF; SCHEDULER_ENABLED=true opts a
  // deployment into autonomous token spend. The daemon shares the same fire path + queue as
  // POST /agent/message, so a scheduled turn inherits the project's MCP tools
  // and streams over SSE.
  const scheduleDaemon: ScheduleDaemon | null = config.schedulerEnabled
    ? createScheduleDaemon({ scheduling: schedulingStore, turnDeps: scheduledTurnDeps })
    : null;
  if (scheduleDaemon) {
    scheduleDaemon.start();
  } else {
    log.info("scheduled-runs daemon disabled (SCHEDULER_ENABLED is not true)");
  }
  projectChatsDeliveryReconciler.start();

  // Recomposed when an admin saves or removes the Anthropic or OpenAI key in Settings.
  const memoryRefreshDaemon = createKeyAwareMemoryRefreshComposition({
    pool: db,
    safetyScreenModel: config.safetyScreenModel,
    safetyInvestigatorModel: config.safetyInvestigatorModel,
    storage: getStorageDriver(),
    emailSender: createEmailSenderFromEnv(),
    appOrigin: configuredAppOrigin(),
  });
  memoryRefreshDaemon.start();
  if (!memoryRefreshDaemon.composed()) log.info("dream daemon idle until an Anthropic or OpenAI key is configured");

  // Lifecycle emails (AWE-230, AWE-233) and the sales new-user digest (#4888); each Admin switch decides the rest.
  const { trialEndingEmailDaemon, lifecycleEmailDaemon } = createLifecycleEmailComposition({
    pool: db,
    config,
    readVerdict: billingService?.readQuotaVerdict ?? null,
  });
  const newUserDigestDaemon = createNewUserDigestComposition({ pool: db, marketplaceConfig: loadMarketplaceConfig() });
  newUserDigestDaemon?.start();

  const galleryCoverWorker = createGalleryCoverRuntime({
    pool: db,
    useVercelSandbox: config.useVercelSandbox,
    sandboxBaseSnapshotId: config.sandboxBaseSnapshotId,
  });
  galleryCoverWorker?.start();
  // Web copies of uploaded Trends media (migration 354): one job at a time per worker process.
  const galleryMediaOptimizeWorker = createGalleryMediaOptimizeWorker({ pool: db });
  galleryMediaOptimizeWorker.start();

  // Build application context for shutdown
  ctx = {
    config,
    db,
    providerConnectionAuthLockPool,
    runtimeTurnLockPool,
    devServerOperationLockPool,
    cursorIssuerReconciler,
    redisPub,
    redisSub,
    redisProjectSub,
    redisUserSub,
    redisChatSub,
    closeJobOwnershipSession: jobOwnershipSession.close,
    staleQueueRecovery,
    eventStore,
    eventBus,
    projectEventBus,
    userEventBus,
    queueManager,
    crawlWorker,
    figParseWorker,
    uploadChunkWorker,
    agentWorker,
    chatEventBus,
    agentInterruptRegistry,
    agentSessionStore,
    videoGenerationWorker,
    server,
    orphanImportsSweep,
    marketplaceCustomerMigration,
    artifactsGcDaemon,
    orphanSessionRecoveryDaemon,
    sandboxReaperDaemon,
    storageSweepDaemon,
    scheduleDaemon,
    memoryRefreshDaemon,
    trialEndingEmailDaemon,
    lifecycleEmailDaemon,
    newUserDigestDaemon,
    provisioningDaemonStop: stopProvisioningDaemon ?? null,
    provisioningReaperDaemon,
    runtimeUsageSweepDaemon,
    cloudRunnerLane,
    sandboxUsageSweepDaemon,
    driveStorageSweepDaemon,
    courtesyRenewalDaemon,
    accountFactsSweepDaemon,
    providerCreditRunwayDaemon,
    cursorUsageSweepDaemon,
    appUsageReconciler,
    appCatalogSyncDaemon,
    runtimeHealthWatchdog,
    galleryCoverWorker,
    galleryMediaOptimizeWorker,
    projectChatsDeliveryReconciler,
  };

  log.info("Worker Engine ready", workerStartedEvent());
}

async function persistSuccessfulAgentTurn(
  db: PgPool,
  projectEventBus: ProjectEventBus,
  session: AgentSession,
  payload: AgentTurnJobPayload,
  chatContextRoot: string | null | undefined,
  generatedVideos: readonly ExtractedGeneratedVideo[],
  touchedFiles: readonly TurnTouchedFile[],
  timingMarks: TurnTimingMarks,
  workspacePullNotice?: string,
  saveFence?: AbortSignal,
): Promise<AgentSuccessfulTurnResult | null> {
  // Artifact finalization drops a bad preview pointer instead of throwing, but
  // video registration and other work above the turn's only projection call can
  // still throw. The wrapper keeps this turn's writes, deletions and folder
  // changes reaching project_files on those exits without making any of them
  // look like success.
  return runWithUnprojectedTurnWorkspaceMutationCompensation(
    db,
    projectEventBus,
    {
      taskId: payload.taskId,
      sessionId: session.id,
      cwdPath: session.cwd_path,
      touchedFiles,
      timingMarks,
      saveFence,
    },
    (markWorkspaceProjectionAttempted) =>
      finalizeSuccessfulAgentTurn(
        db,
        projectEventBus,
        session,
        payload,
        chatContextRoot,
        generatedVideos,
        touchedFiles,
        timingMarks,
        markWorkspaceProjectionAttempted,
        workspacePullNotice,
        saveFence,
      ),
  );
}

async function finalizeSuccessfulAgentTurn(
  db: PgPool,
  projectEventBus: ProjectEventBus,
  session: AgentSession,
  payload: AgentTurnJobPayload,
  chatContextRoot: string | null | undefined,
  generatedVideos: readonly ExtractedGeneratedVideo[],
  touchedFiles: readonly TurnTouchedFile[],
  timingMarks: TurnTimingMarks,
  markWorkspaceProjectionAttempted: () => void,
  workspacePullNotice?: string,
  saveFence?: AbortSignal,
): Promise<AgentSuccessfulTurnResult | null> {
  const taskId = payload.taskId;
  // Before discovery, not after: the card has to exist in this chat's own
  // manifest for the same finalization pass to surface it. The imagegen MCP
  // server cannot write it — it is confined to the project tree every chat of
  // the project shares and has no way to name the chat that ordered the video.
  await registerGeneratedVideoDownloads({
    sessionId: session.id,
    workspaceCwd: session.cwd_path,
    chatContextRoot,
    videos: generatedVideos,
  });
  const finalizeStartedAt = Date.now();
  const discovery = await finalizeArtifacts(session.cwd_path, {
    sessionId: session.id,
    chatContextRoot,
  }).finally(() => {
    timingMarks.mark(TURN_TIMING_FIELD_NAMES.finalizeMs, Math.max(0, Date.now() - finalizeStartedAt));
  });
  const finalizationOutcome = resolveArtifactFinalizationOutcome(discovery);
  // Marked before the call, not after: once the projection starts it owns this
  // turn's writes, and a compensating second write-only sync would rewrite
  // project_files.metadata and strip the checkpoint_id this pass just stamped.
  markWorkspaceProjectionAttempted();
  const sideEffects = await persistFinalizedWorkspaceSideEffects(db, projectEventBus, {
    taskId,
    sessionId: session.id,
    cwdPath: session.cwd_path,
    touchedFiles,
    hasPreferredArtifact: discovery.preferredItem !== null,
    finalizationOutcome,
    timingMarks,
    autoPublishSites: true,
    saveFence,
  });
  const { checkpoint, sync } = sideEffects;
  const siteAutoPublishFailureSummary = summarizeSiteAutoPublishFailures(sync.autoPublishFailures);

  // Cap retained snapshots per task — the new checkpoint is the latest, so it survives.
  // Best-effort: a prune failure must not fail the turn the user is watching.
  let prunedCheckpoints = 0;
  if (checkpoint) {
    try {
      prunedCheckpoints = (await pruneTaskCheckpoints(db, taskId)).deleted;
    } catch (err) {
      log.warn("checkpoint prune failed", { task_id: taskId, error: String(err) });
    }
  }

  log.info("v2 agent turn persisted", {
    task_id: taskId,
    session_id: session.id,
    checkpoint_id: checkpoint?.id ?? null,
    preview_path: discovery.preferredPath,
    files_synced: sync.synced,
    files_skipped: sync.skipped,
    files_skipped_by_path: sync.skippedFiles?.slice(0, 50) ?? [],
    checkpoints_pruned: prunedCheckpoints,
    site_auto_publish_failure_count: siteAutoPublishFailureSummary.count,
    site_auto_publish_failure_reasons: siteAutoPublishFailureSummary.reasons,
  });

  const turnNotice = combineWorkspaceTurnNotices(
    workspacePullNotice,
    buildWorkspaceUploadDeletionNotice(sync.unownedDeletionPaths ?? []),
    buildSiteAutoPublishFailureNotice(sync.autoPublishFailures, countPublishedSiteUpdates(sync.autoPublishResults)),
  );
  return {
    workspaceSync: sync,
    ...(turnNotice ? { turnNotice } : {}),
  };
}

main().catch((err: unknown) => {
  log.error("Fatal error", { error: String(err) });
  process.exit(1);
});
