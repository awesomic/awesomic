import { randomUUID } from "node:crypto";
/**
 * v2 agent worker — pulls `agent-turn` jobs from the shared QueueManager
 * and runs them through `runAgentTurn`.
 *
 * Each job carries `{ sessionId, taskId, messageId }`. The worker:
 *   1. Loads the session, flips status to `running`.
 *   2. Resolves the user-authored prompt via `resolvePrompt(data)` (the
 *      API persisted it to `agent_messages` before enqueueing).
 *   3. Completes the optional first-turn Instant Read before seeding the
 *      provider turn's transcript sequence.
 *   4. Streams envelopes from `runAgentTurn()`, calling
 *      `store.appendMessage(env)` + `bus.publish(env)` for each.
 *   5. On `done`: persists the new provider session/thread id, flips status back
 *      to `idle` / `error`.
 *
 * No BullMQ. We reuse the existing ioredis-backed `QueueManager` so
 * concurrency, recovery, and observability stay consistent with the rest
 * of the runtime.
 *
 * Lifecycle: `start()` spawns a blocking dequeue loop; `stop()` requests a
 * graceful shutdown after the current job (if any) settles.
 */

import { mkdir } from "node:fs/promises";
import { agentRunActivationUserId, recordActivation } from "@/admin-profiles/record-activation.ts";
import { savedFusionPanelsForTurn } from "@/agent/agent-call/fusion-pending-synthesis.ts";
import { withAgentFilesystemAuthReadRoots } from "@/agent/agent-filesystem-policy-builder.ts";
import {
  ARTIFACT_CONTEXT_MESSAGE_FIELD,
  type ArtifactContext,
  extractPromptArtifactContext,
} from "@/agent/artifact-context.ts";
import { type BudgetPauseSnapshot, buildBudgetPauseSnapshot } from "@/agent/budget-pause-snapshot.ts";
import { SOMIC_APPS_MCP_SERVER } from "@/agent/capabilities/apps-tool-names.ts";
import type { ProjectChatsToolRuntime } from "@/agent/capabilities/project-chats-tool.ts";
import type { AgentRuntimeCapabilityConfig } from "@/agent/capabilities/runtime-config.ts";
import type { ScheduleToolRuntime } from "@/agent/capabilities/schedule-tool.ts";
import type { SkillToolRuntime } from "@/agent/capabilities/skill-tool.ts";
import type { TrendsSubmitToolRuntime } from "@/agent/capabilities/trends-submit-tool.ts";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { buildRecapTurnNote } from "@/agent/chat-recap.ts";
import { loadLatestReplyRecap } from "@/agent/chat-recap-updater.ts";
import { providerSessionModelFromOptions } from "@/agent/claude-provider-session-policy.ts";
import {
  autoCompactThresholdTokens,
  CONTEXT_WINDOW_TOKENS_BY_MODEL,
  contextWindowTokensForModel,
  estimateSessionContextTokens,
  shouldAutoCompact,
} from "@/agent/compaction/auto-compact-trigger.ts";
import {
  buildResumeSeedPrompt,
  compactAgentSessionAutomatically,
  consumeDeferredCompactionRequest,
} from "@/agent/compaction/compaction-service.ts";
import {
  archiveSessionWithDeferredCompactionExpiry,
  CONTEXT_COMPACTION_OUTCOME_LOG,
  finalizeCompactionBoundary,
  finalizeDeferredCompactionTerminal,
  getDeferredCompactionRequest,
} from "@/agent/compaction/compaction-store.ts";
import type { AgentExternalEventRegistry } from "@/agent/event-registry.ts";
import { attachProjectFigmaToolForTask, FIGMA_TOOL_MCP_SERVER, FIGMA_TOOL_SLUG } from "@/agent/figma-runtime.ts";
import { recordAgentSeedFileUsage } from "@/agent/file-usage-provenance.ts";
import {
  type InstantReadRunner,
  resolveInstantReadRuntimeLocation,
  runInstantReadFailOpen,
} from "@/agent/instant-read.ts";
import {
  type AgentInterruptRegistry,
  SessionStopUnwindingError,
  TaskTurnAdmissionDrainingError,
} from "@/agent/interrupts.ts";
import type { QueryFn, RunAgentTurnInput } from "@/agent/loop.ts";
import { resolveTaskRuntimeAgentToolState } from "@/agent/mcp-bindings.ts";
import { mergeRuntimeMcpConfig } from "@/agent/mcp-runtime-merge.ts";
import {
  AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD,
  AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD,
  AGENT_MESSAGE_REQUESTED_MODEL_FIELD,
  AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD,
  AGENT_MESSAGE_ROUTE_DECISION_FIELD,
  AGENT_MESSAGE_ROUTING_REASON_FIELD,
  parseAgentMessageExecutionContext,
  parseStudioMediaPolicy,
} from "@/agent/message-execution-context.ts";
import { parseStoredRouteDecision } from "@/agent/model-capabilities/persistence.ts";
import { readTrialModelPolicy } from "@/agent/model-capabilities/trial-model-policy.ts";
import { buildPersonalConnectionPolicy } from "@/agent/personal-connection-use.ts";
import { extractPromptAttachments, type PromptAttachment } from "@/agent/prompt-attachments.ts";
import { bindPromptSkillSnapshots } from "@/agent/prompt-skill-bindings.ts";
import {
  CURSOR_FAKE_BROKER_CRASH_SOURCE_PROBE_SCRIPT,
  formatCursorFakeBrokerCrashPullDiagnostic,
  inspectCursorFakeBrokerCrashSourceProbe,
  type MaterializedCursorFakeBroker,
  materializeCursorFakeBroker,
  resolveCursorFakeBrokerConfig,
} from "@/agent/provider-auth/cursor-fake-broker.ts";
import { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import { isManagedCodexRoute, type ManagedCodexRouteSnapshot } from "@/agent/provider-auth/managed-codex-route.ts";
import type { ActiveProviderAuthTurn, ProviderAuthRuntime } from "@/agent/provider-auth/runtime.ts";
import {
  type MaterializedScriptedTurn,
  materializeScriptedTurn,
  withScriptedTurnCredentialDigest,
} from "@/agent/provider-auth/scripted-turns.ts";
import { resolveScriptedTurnConfig } from "@/agent/provider-auth/staging-fake-provider.ts";
import { assertThinCodexAuthSource } from "@/agent/providers/codex/thin-runtime.ts";
import { removeChatContextProviderCredentialStores } from "@/agent/providers/provider-credential-stores.ts";
import { type AgentProviderRegistry, createAgentProviderRegistry } from "@/agent/providers/registry.ts";
import type { AgentQuestionRuntime } from "@/agent/questions.ts";
import { acquiredRuntimeRouteFacts } from "@/agent/route-facts.ts";
import type { RunAgentCaller, RunAgentTurnRegistry } from "@/agent/run-agent/cross-worker.ts";
import { sharedTreeSubAgentRefusal } from "@/agent/run-agent/turn-host.ts";
import { runnerMcpBundleGate } from "@/agent/runner-mcp-bundle-gate.ts";
import {
  combineRuntimeCapabilityPrompts,
  RUNTIME_CAPABILITY_PROMPT_DIGEST_OPTION,
  resolveRuntimeCapabilityPrompt,
  runtimeCapabilityPromptDigest,
} from "@/agent/runtime-capabilities.ts";
import type { materializeAvailableRuntimeManualSkills } from "@/agent/runtime-manual-skill-materialization.ts";
import {
  type RuntimeAcquisitionFailure,
  recordSandboxLifecycle,
  runtimeAcquisitionOutcome,
  type SandboxLifecycleTurn,
  terminalCleanupOutcome,
} from "@/agent/sandbox-lifecycle-log.ts";
import {
  AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION,
  type AgentSession,
  type AgentSessionStore,
  agentSessionStopGeneration,
} from "@/agent/session.ts";
import { claimNonceFromOptions, type PushTerminalTransition } from "@/agent/session-finalize.ts";
import { resolveTaskRuntimeSkillState } from "@/agent/skill-bindings.ts";
import {
  agentPostPromptText,
  buildInstantReadConversationContinuationPrompt,
  buildInstantReadPendingPrompt,
  loadTaskConversationContextPrompt,
  splitTurnContextPreamble,
} from "@/agent/task-conversation-context.ts";
import { resolveTurnPromptInputs } from "@/agent/turn-prompt-inputs.ts";
import { providerHealthObservationFor } from "@/agent/turn-settlement.ts";
import { DEFAULT_MODEL_BY_PROVIDER, publishQueuedLifecycle } from "@/agent/turn-start.ts";
import { createTurnTimingMarks, TURN_TIMING_FIELD_NAMES, type TurnTimingMetadata } from "@/agent/turn-timing.ts";
import {
  hostWatcherSeesTurnWrites,
  mergeTurnTouchedFilesWithWorkspacePull,
  workspacePullAuthorityFromResult,
} from "@/agent/turn-touched-files.ts";
import type { AgentUserProfileContext } from "@/agent/user-profile-context.ts";
import { extractPromptVideoContext, type VideoSelectionContext } from "@/agent/video-selection-context.ts";
import {
  resolveChatContextForTaskWorkspace,
  resolveClaimedWorkspaceMode,
  resolveExistingChatContextForTaskWorkspace,
  type WorkspacePromptContext,
} from "@/agent/workspace.ts";
import { writeWorkspaceAppsGate } from "@/agent/workspace-apps.ts";
import { NO_WORKSPACE_IGNORE_RULES, type WorkspaceIgnoreRules } from "@/agent/workspace-ignore-rules.ts";
import {
  buildWorkspaceOverwriteNotice,
  buildWorkspacePullTruncationNotice,
  buildWorkspaceStaleBaseConflictNotice,
  combineWorkspaceTurnNotices,
} from "@/agent/workspace-pull-truncation-notice.ts";
import { seedWorkspaceFromTask } from "@/agent/workspace-seed.ts";
import type { WorkspaceSettlementReceipt } from "@/agent/workspace-settlement-receipt.ts";
import type { WorkspaceSyncResult } from "@/agent/workspace-sync.ts";
import { resolveTurnAudience } from "@/apps/app-chat-access.ts";
import type { AppsRuntime } from "@/apps/apps-service.ts";
import { admittedPayerTeam, resolveTurnPayerTeamId } from "@/billing/turn-payer-team.ts";
import type { PgPool } from "@/db/pool.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import { resolveTurnGitCredential } from "@/integrations/user-github-connection.ts";
import { type HumanBriefSettlementHook, prepareHumanBriefTurn } from "@/marketplace/brief-turn-context.ts";
import { resolveMemoryBrokerCapability } from "@/memory/memory-turn-capability.ts";
import type { BrokeredMediaLedger } from "@/monitoring/brokered-media-ledger.ts";
import { type CostAggregator, estimateTurnTokenCostUsd, type UsageContext } from "@/monitoring/cost-aggregator.ts";
import type { ExtractedGeneratedVideo } from "@/monitoring/mcp-generated-video-extractor.ts";
import {
  mcpMediaUsageIdempotencyKey,
  videoGenerationFailureEventFields,
  videoUsagePersistenceFailureEventFields,
} from "@/monitoring/mcp-usage-extractor.ts";
import { tokenUsageAttemptIndex } from "@/monitoring/token-usage-attempt.ts";
import { projectFilesTreeMode } from "@/project-files/agent-project-file-sync-contract.ts";
import { parseQueuedAgentPost } from "@/projects/project-chat-delivery-input.ts";
import { type PostRoute, queuedProjectChatPostAllowed } from "@/projects/project-chats.ts";
import { resolveTransferAction } from "@/projects/transfer-turn-capability.ts";
import { parseWorkspaceModelEnabled } from "@/projects/workspace-model-flag.ts";
import { createCursorFusionWorkerHooks } from "@/queue/cursor-fusion-worker.ts";
import { createCursorTurnBudgetTracker } from "@/queue/cursor-turn-budget.ts";
import { type InstantReadTurn, startInstantReadTurn } from "@/queue/instant-read-turn.ts";
import type { JobOwnershipLock } from "@/queue/job-ownership-lock.ts";
import { reconcilePrivateFsOperationLifecycle } from "@/queue/private-fs-operation-lifecycle.ts";
import {
  projectRuntimeRequiresBrokeredProvisioning,
  projectRuntimeServerId,
  provisionProjectRuntime,
  resolveLockedProjectRuntimeRefusal,
  resolveProjectRuntimeAdmissionRefusal,
} from "@/queue/project-runtime-provisioning.ts";
import {
  PERSONAL_CODEX_CONTENTION_DEFER_REASON,
  PERSONAL_CODEX_CONTENTION_MAX_WAIT_MS,
  PERSONAL_CODEX_CONTENTION_RETRY_DELAY_MS,
  ProviderAccountContentionDeferredError,
  resolvePersonalCodexContention,
} from "@/queue/provider-account-contention.ts";
import {
  createHostProviderAuthContainmentManager,
  createProviderAuthDestroyedRelease,
  type ProviderAuthContainmentRelease,
  providerAuthMaterializationContainment,
  retireProviderAuthRuntimeWithHeldLocks,
  shouldRetainProviderAuthRuntimeFence,
} from "@/queue/provider-auth-containment.ts";
import {
  createProviderRetryAdmission,
  type ProviderAuthFinalizationStatePatch,
  type ProviderRetryAdmissionService,
} from "@/queue/provider-retry-admission.ts";
import type { QueueManager } from "@/queue/queue-manager.ts";
import {
  acquireTurnStartLocks,
  type RuntimeTurnLockClient,
  type RuntimeTurnLockLease,
  RuntimeTurnTryLockStatus,
} from "@/queue/runtime-turn-lock.ts";
import {
  createSessionCostGuard,
  type DurableSessionBudgetGuard,
  deriveSessionBudgetState,
  type SessionBudgetState,
} from "@/queue/session-cost-guard.ts";
import {
  createThinProvider,
  promptSkillsForTurn,
  providerSessionCoreFromOptions,
  resolveThinTurnRouting,
  suppressesCapabilitySeed,
} from "@/queue/thin-turn-routing.ts";
import {
  AgentPromptResolutionError,
  classifyProviderFailure,
  RetryableTurnFailureError,
  turnFailureMessage,
} from "@/queue/turn-failure.ts";
import { createTurnFailureStore, type TurnFailureStore } from "@/queue/turn-failure-store.ts";
import { createTurnRetryCoordinator } from "@/queue/turn-retry-coordinator.ts";
import type { ClaimedQueueJob, QueueJob } from "@/queue/types.ts";
import { type AgentFilesystemPolicy, agentFilesystemPolicyWorkingRoot } from "@/runtime/agent-filesystem-policy.ts";
import type { ProviderAuthRuntimeRetirementInput } from "@/runtime/provider-auth-runtime-retirement.ts";
import { runtimeProvisioningPromptFor } from "@/runtime/provisioning-capability-prompt.ts";
import type { RuntimeEventStore } from "@/runtime/runtime-event-store.ts";
import { issueRuntimeProxyTokens, revokeRuntimeProxyTokens } from "@/runtime/runtime-proxy-tokens.ts";
import type { RuntimeServerStore } from "@/runtime/runtime-server-store.ts";
import type { RuntimeTokenStore } from "@/runtime/runtime-token-store.ts";
import {
  FILESYSTEM_CONFINEMENT_READINESS_KEY,
  isRunnerRuntimeProvider,
  type RuntimeBackendKind,
  runtimeServerName,
} from "@/runtime/runtime-wire.ts";
import * as appRuntimeKeepalive from "@/sandbox/app-runtime-timeout-keepalive.ts";
import { DigitalOceanDropletBackend } from "@/sandbox/backends/digitalocean.ts";
import type { probeVercelSandboxPresenceByName } from "@/sandbox/backends/vercel.ts";
import { recordTurnBridgeDiagnosis, recordWorkspaceBridgeSecondaryAction } from "@/sandbox/bridge-diagnosis-store.ts";
import type { seedSandboxCapabilities } from "@/sandbox/capabilities-seed.ts";
import { createRunnerUnreachableWriteBack } from "@/sandbox/digitalocean/runner-health.ts";
import type { RunnerRpcTransport } from "@/sandbox/digitalocean/runner-rpc.ts";
import type {
  pullWorkspaceFromSandbox,
  pushWorkspaceToSandbox,
  restorePersistentWorkspaceToSandbox,
  WorkspaceBridgeResult,
} from "@/sandbox/file-bridge.ts";
import { type AcquiredChat, releaseChatSandbox, sandboxAcquisitionOwnershipSettled } from "@/sandbox/lifecycle.ts";
import { recordTeardownFailure } from "@/sandbox/metrics.ts";
import { isProjectVmRestartRefusal } from "@/sandbox/project-drive-access.ts";
import { type ProjectDriveRuntime, projectRunsOnDrive } from "@/sandbox/project-drive-runtime.ts";
import { createProjectVmLeases, type ProjectVmLeases } from "@/sandbox/project-vm-lease.ts";
import type { CursorJwtIssuer } from "@/sandbox/proxy/cursor-issuer.ts";
import type { CursorIssuerLifecycleQuery } from "@/sandbox/proxy/cursor-issuer-lifecycle-store.ts";
import type { SandboxTimeoutHeartbeat } from "@/sandbox/timeout-heartbeat.ts";
import {
  createSandboxWarmLeaseManager,
  type SandboxWarmLeaseManager,
  WARM_LEASE_SHUTDOWN_DISPOSITIONS,
  type WarmLeaseCheckout,
} from "@/sandbox/warm-lease.ts";
import { createWarmLeaseIdleDestroyGuard } from "@/sandbox/warm-lease-idle-guard.ts";
import { cursorProviderEnabled, cursorRouteInIsolatedRuntimes, loadConfigSafe } from "@/shared/config.ts";
import { createLogger, formatErrorChain, type Logger } from "@/shared/logger.ts";
import {
  type AgentEventEnvelope,
  type AgentSessionStatus,
  CONTEXT_COMPACTION_ERROR_CODES,
  isAgentInterruptReason,
} from "@/shared/types/events.ts";
import {
  ProjectWorkspaceRolloutAdmissionError,
  type ProjectWorkspaceRolloutOrigin,
  type ProjectWorkspaceRolloutState,
  resolveProjectWorkspaceRolloutAuthorityMode,
} from "@/workspace-rollout/workspace-project-rollout-state.ts";
import { appendSyntheticAssistantMessage } from "./agent-message-appender.ts";
import {
  buildTurnToolConfig,
  runAgentTurnHost,
  runtimeConfigWithAppsTool,
  runtimeConfigWithScheduleTool,
  runtimeConfigWithSkillTool,
  type TurnToolRuntimes,
} from "./agent-runtime-tool-config.ts";
import { resolveAgentSpendStopPolicy } from "./agent-spend-stop-policy.ts";
import {
  AGENT_TURN_ABORT_REASONS,
  abortAgentTurn,
  agentTurnAbortError,
  interruptReasonForAbort,
  isIntentionalAgentTurnInterruption,
  workerShutdownSignal,
} from "./agent-turn-abort-disposition.ts";
import { resolveAgentTurnContext } from "./agent-turn-author.ts";
import type {
  AgentFailedTurnWorkspaceWritesInput,
  AgentSuccessfulTurnInput,
  AgentSuccessfulTurnResult,
  AgentTurnJobPayload,
  SettlementRecoveryWorkspaceInput,
} from "./agent-turn-contract.ts";
import { isTurnFailureStreakExempt, isUserStopAbort } from "./agent-turn-crash-disposition.ts";
import { createAgentTurnDispositionHandler } from "./agent-turn-disposition-handler.ts";
import {
  bindProviderAuthTerminalFailure,
  type ExecuteAgentTurnInput,
  executeAgentTurn,
  type SandboxRecoveryBuildContext,
} from "./agent-turn-execution.ts";
import { classifyAgentTurnFailureError, classifyLiveTurnSettlement } from "./agent-turn-failure-cause.ts";
import { requireResolvedAgentPrompt } from "./agent-turn-prompt.ts";
import { deriveAgentTurnPushOutcome } from "./agent-turn-push-outcome.ts";
import { type AgentTurnUsageSnapshot, mergeTurnUsageSnapshots } from "./agent-turn-usage.ts";
import {
  AGENT_WORKER_TERMINAL_MESSAGE_KEYS,
  createAgentWorkerLifecycle,
  terminalLifecycleMessageKey,
} from "./agent-worker-lifecycle.ts";
import { type AgentRuntimeConfigInput, resolveTurnVideoStudio } from "./agent-worker-runtime-config.ts";
import { createAgentWorkerTaskVmRecovery } from "./agent-worker-task-vm-recovery.ts";
import { replaceVanishedTaskVm } from "./agent-worker-task-vm-replacement.ts";
import { createTurnMediaSpend, recordBrokeredSpend } from "./brokered-media-settlement.ts";
import { isPersonalProviderLimit } from "./consecutive-failure-evidence.ts";
import { createCursorJwtAgentIntegration } from "./cursor-jwt-agent-integration.ts";
import type { CursorIssuerHeartbeatScheduler } from "./cursor-jwt-turn-lifecycle.ts";
import {
  drainLegacyDomainFollowUp,
  isLegacyDomainFollowUpTurn,
  LEGACY_DOMAIN_FOLLOW_UP_DRAIN_UNAVAILABLE,
} from "./legacy-follow-up-drain.ts";
import { loadImageAwareRuntimeCapabilityConfig } from "./media-runtime-config.ts";
import {
  buildPostProviderWorkspaceReceipt,
  createPostProviderSettlementPersistence,
  executePostProviderSettlement,
  shouldSynthesizeSettlementTurnError,
} from "./post-provider-settlement.ts";
import { projectVmLifecycleLockKey } from "./project-vm-lifecycle-lock.ts";
import { providerAttemptPrompts, vercelProviderContinuation } from "./provider-drop-continuation.ts";
import { decideQueuedDelivery, earlierQueuedDelivery, queuedDeliveryNeedsTranscript } from "./queued-delivery-guard.ts";
import {
  assertQueuedExecutionRouteReceipt,
  assertQueuedRouteDecisionBinding,
} from "./queued-route-decision-binding.ts";
import { refreshQueuedTurnClaim } from "./queued-turn-ownership.ts";
import { recordRootTurnTokenUsage } from "./root-turn-token-usage.ts";
import { decideRunawayCap, settleRunawayCap } from "./runaway-guard-evidence.ts";
import { openWorkerProviderRunFence, type RuntimeServerReplayFence } from "./runtime-server-replay-fence.ts";
import { deliverRuntimeSkills } from "./runtime-skill-delivery.ts";
import {
  createProjectVmUsageRecorders,
  createSandboxLeaseUsageRecorders,
  createSessionUsageContextLoader,
} from "./sandbox-compute-billing.ts";
import { admitRecoveredSandboxWorkspace } from "./sandbox-recovery-admission.ts";
import { SandboxProviderReplayRefusedError } from "./sandbox-turn-checkout.ts";
import { completeRequiredWorkspaceRestore, sandboxEgressAllowDomains } from "./sandbox-turn-policy.ts";
import {
  type claimSandboxTurnRecovery,
  sandboxProviderAdmissionState,
  type sandboxProviderCheckoutGeneration,
} from "./sandbox-turn-provider-admission.ts";
import { admitInitialSavedSkillSandbox } from "./saved-skill-catalog-readiness.ts";
import { retireSettledTurnLease, settleFinalDelivery } from "./settled-turn-lease.ts";
import { resumeTurnSettlement, retireExhaustedTurnSettlement } from "./settlement-recovery.ts";
import { handleSettlementRedelivery } from "./settlement-redelivery.ts";
import { type acquireSettlementSandbox, assertSettlementProjectActive } from "./settlement-sandbox-checkout.ts";
import { enqueueStudioCutContinuation } from "./studio-cut-continuation.ts";
import {
  settleTurnTerminally,
  transitionTurnNonterminally,
  type WorkerTerminalSettlementContext,
} from "./terminal-session-settlement.ts";
import { resolveQueuedPayerTeamId, resolveTurnActorUserId } from "./turn-actor.ts";
import type { TurnDisposition } from "./turn-disposition.ts";
import { initialTurnFilesystemPolicy } from "./turn-filesystem-policy.ts";
import { logTurnFinished } from "./turn-finished-log.ts";
import { addTurnSecrets, emptyKeychain, keychainTurnSandbox, resolveTurnKeychain } from "./turn-keychain.ts";
import { createTurnConnectorCallSink, recordResolvedMcpBindingsForTurn } from "./turn-mcp-telemetry.ts";
import { createTurnOutputObserver } from "./turn-output-observer.ts";
import {
  buildDriveCopyPendingNote,
  driveTurnEndNotice,
  type ProjectDriveTurn,
  prepareDriveTurnSettlement,
  readDriveOverwrites,
  settleProjectDriveTurnFromMirror,
  startProjectDriveTurn,
} from "./turn-project-drive.ts";
import { createTurnProviderProcessScope } from "./turn-provider-process-scope.ts";
import { resolveTurnProviderRouting } from "./turn-provider-routing.ts";
import { assertStoredRoutesStillHold } from "./turn-route-revalidation.ts";
import { acquireVercelTurnRuntime, resolveVercelTurnVm, type VercelTurnVm } from "./turn-runtime-acquire.ts";
import { applyTurnSealedPolicy, configureSealedPolicyRevocation } from "./turn-sealed-policy.ts";
import {
  claimTurnSettlementResume,
  loadTurnSettlement,
  MAX_TURN_SETTLEMENT_RESUME_ATTEMPTS,
  markTurnSettlementPending,
  settlementResumeRetryDelayMs,
} from "./turn-settlement-store.ts";
import { childBalanceReader, createTurnSpendMeter, watchTurnBrokeredSpend } from "./turn-spend-meter.ts";
import { pullTurnWorkspace } from "./turn-workspace-pull.ts";
import { resolveStoppedTurnOutcome, settleUserStoppedTurnCrash } from "./user-stop-settlement.ts";
import { buildWorkerWarmLeaseParkingFacts, finishWarmLeaseTimeoutHandoff } from "./warm-lease-finalization.ts";
import { createWarmLeaseSettlementRecovery } from "./warm-lease-settlement-recovery.ts";
import { resolveWorkspaceRuntimeReuse } from "./workspace-push-telemetry.ts";

export type { AgentSuccessfulTurnResult, AgentTurnJobPayload } from "./agent-turn-contract.ts";
export type { AgentTurnUsageSnapshot } from "./agent-turn-usage.ts";
export { sandboxEgressAllowDomains, sandboxQuotaBlock } from "./sandbox-turn-policy.ts";
export { FINAL_ATTEMPT_ERROR_MESSAGE } from "./terminal-session-settlement.ts";
export { finishWarmLeaseTimeoutHandoff } from "./warm-lease-finalization.ts";
export { runtimeConfigWithScheduleTool, runtimeConfigWithSkillTool };

const log = createLogger("agent-worker");

/** Returns true only when the existing warm-lease manager proved destruction. */
export function stopHeartbeatAfterConfirmedWarmLeaseDestroy(
  result: { destroyed: boolean } | undefined,
  stopHeartbeat: () => void,
): boolean {
  if (result?.destroyed !== true) return false;
  stopHeartbeat();
  return true;
}

/** A cleared checkout is not proof that a turn was never responsible for a warm lease. */
export function shouldStopFinalSandboxTimeoutHeartbeat(input: {
  hasOwnedWarmLease: boolean;
  heartbeatAlreadyStopped: boolean;
}): boolean {
  return !input.hasOwnedWarmLease && !input.heartbeatAlreadyStopped;
}

/** QueueJob `type` discriminator for v2 agent-turn jobs. */
export const AGENT_TURN_JOB_TYPE = "agent_turn";
export const DEFAULT_MAX_DELIVERY_ATTEMPTS = 3;
const PROJECT_TREE_LEASE_BUSY_REQUEUE_DELAY_MS = 1_000;
/** A job another live worker still runs is retried after this, until that worker lets go. */
export const JOB_OWNED_ELSEWHERE_DEFER_MS = 5_000;
/** A turn that waited its bound behind a project VM drain retries after this. */
const PROJECT_VM_DRAIN_REQUEUE_DELAY_MS = 5_000;
/** How long a delivery waits before checking again whether the chat's earlier turn has run. */
const EARLIER_TURN_WAIT_DELAY_MS = 1_000;
/**
 * The Cursor turn's occurrence was already claimed, so this delivery is a repeat.
 * Why it repeated is unknown here, so the copy names no restart.
 */
export const CURSOR_UNSAFE_REPLAY_MESSAGE =
  "This turn was not run again because it may already have incurred usage charges. Please retry in a new message.";
export const UNKNOWN_SANDBOX_LEASE_OWNER = "unknown-owner";
/**
 * Session statuses in which a picked-up turn's claim is still unsettled, so a Stop counted
 * after pickup is this worker's to settle. Named members only: a new status fails closed.
 */
const UNSETTLED_TURN_SESSION_STATUSES: ReadonlySet<AgentSessionStatus> = new Set([
  "queued",
  "running",
  "awaiting_user",
]);
const TERMINAL_LIFECYCLE_STATUSES: ReadonlySet<AgentSessionStatus> = new Set([
  "idle",
  "error",
  "interrupted",
  "archived",
]);

/** Identifies user-visible lifecycle settlements in durable transcripts/tests. */
export function isTerminalLifecycleEnvelope(env: AgentEventEnvelope): boolean {
  return (
    env.message_type === "lifecycle" &&
    env.content.type === "lifecycle" &&
    TERMINAL_LIFECYCLE_STATUSES.has(env.content.status)
  );
}

export { bindProviderAuthTerminalFailure };

export interface AgentWorkerDeps extends Pick<TurnToolRuntimes, "browserTabs"> {
  queue: QueueManager;
  /**
   * Cross-worker hold on each claimed job for the whole turn. During a release
   * the old and new worker overlap; a job another worker holds is handed back,
   * never run twice.
   */
  jobOwnership: JobOwnershipLock;
  store: AgentSessionStore;
  bus: ChatEventBus;
  /** Resolves the user prompt for this turn. */
  resolvePrompt: (payload: AgentTurnJobPayload) => Promise<string>;
  /** Bounded first-turn observation persisted before the real turn seeds its transcript seq. */
  instantRead?: InstantReadRunner;
  /** Resolves structured prompt attachments for this turn. */
  resolvePromptAttachments?: (payload: AgentTurnJobPayload) => Promise<PromptAttachment[]>;
  resolvePromptUserProfile?: (payload: AgentTurnJobPayload) => Promise<AgentUserProfileContext | null>;
  /** Resolves the flag-enabled chat-private platform root. */
  resolveChatContext?: typeof resolveChatContextForTaskWorkspace;
  /** Strict read-only context lookup for provider-free settlement recovery. */
  resolveSettlementChatContext?: typeof resolveExistingChatContextForTaskWorkspace;
  /** Resolves the Video Studio selection context persisted on this turn's user message. */
  resolvePromptVideoContext?: (payload: AgentTurnJobPayload) => Promise<VideoSelectionContext | null>;
  /** Test seam for the task-level fresh-provider handoff projection. */
  loadTaskConversationContext?: (input: {
    taskId: string;
    currentMessageId: string;
    currentPrompt: string;
  }) => Promise<string>;
  /** Resolves the artifact context persisted on this turn's user message. */
  resolvePromptArtifactContext?: (payload: AgentTurnJobPayload) => Promise<ArtifactContext | null>;
  /** Optional override for the SDK call (test injection). */
  queryFn?: QueryFn;
  /** Focused-test override for the provider turn executor. */
  runAgentTurn?: ExecuteAgentTurnInput["run"];
  /** Workspace watcher factory. Production defaults to runAgentTurn's native watcher. */
  watcherFactory?: RunAgentTurnInput["watcherFactory"];
  /** Provider selector. Defaults to Claude/Codex registry. */
  providerRegistry?: AgentProviderRegistry;
  /** Reads the Admin -> Infra Video Studio switch for a turn. Defaults to the pool's row, and off without a pool. */
  resolveVideoStudioEnabled?: () => Promise<boolean>;
  /** Resolves v2 canonical tools/MCP config for this turn. */
  resolveRuntimeConfig?: (input: AgentRuntimeConfigInput) => Promise<AgentRuntimeCapabilityConfig>;
  /** Registers live abort controllers for POST /agent/sessions/:id/interrupt. */
  interruptRegistry?: AgentInterruptRegistry;
  /** Shares the running turn's seq allocator with in-process tools/routes. */
  externalEventRegistry?: AgentExternalEventRegistry;
  /** Runtime for the built-in ask_user_question tool. */
  questionRuntime?: AgentQuestionRuntime;
  /** `run_agent`: this worker's live turns, and the caller that reaches whichever worker owns a turn. */
  runAgentRegistry?: RunAgentTurnRegistry;
  runAgentCaller?: RunAgentCaller;
  /** Runtime for the inline `schedule` tool (lets the chat agent manage scheduled runs). */
  scheduleRuntime?: Omit<ScheduleToolRuntime, "currentMessageId">;
  /** Runtime for the inline `skills` tool (lets the chat agent create user skills). */
  skillRuntime?: SkillToolRuntime;
  /** Project chats tools (list/read/archive/post/create). Absent → the turn runs without them. */
  projectChatsRuntime?: Omit<ProjectChatsToolRuntime, "currentMessageId">;
  /** The agent's Trends submission tool. Absent → the turn runs without it. */
  trendsSubmitRuntime?: Omit<TrendsSubmitToolRuntime, "currentMessageId">;
  /** Connected apps (Composio) for the host Claude lane's in-process `apps` server; absent without a key. */
  appsRuntime?: AppsRuntime;
  /** Records per-turn token usage + cost into `usage_records` for billing. */
  costAggregator?: CostAggregator;
  /**
   * Host-observed media spend from the /proxy/openrouter broker. Without it a
   * brokered turn records no media charge at all — the provider's own cost
   * claim is never a substitute.
   */
  brokeredMediaLedger?: BrokeredMediaLedger;
  /** Session-scoped Vercel sandbox leases. Override only in focused lifecycle tests. */
  sandboxLeaseManager?: SandboxWarmLeaseManager;
  /** One shared VM per project-mode project on Vercel; injected in tests. */
  projectVmLeases?: ProjectVmLeases;
  /** The project Drive wiring: bound to this worker's project VM leases at creation. */
  projectDrive?: ProjectDriveRuntime;
  /** Focused-test override for the global Vercel runtime flag. Production reads config. */
  useVercelSandbox?: boolean;
  /** Exact control-plane absence probe. Override only in recovery integration tests. */
  probeVercelSandboxPresence?: typeof probeVercelSandboxPresenceByName;
  /** Durable one-recovery CAS. Override only in recovery integration tests. */
  claimSandboxRecovery?: typeof claimSandboxTurnRecovery;
  /** Durable checkout generation. Override only in focused Vercel turn tests. */
  sandboxProviderCheckoutGeneration?: typeof sandboxProviderCheckoutGeneration;
  /** No-replay fence for DigitalOcean/host turns. Override only in focused worker tests. */
  runtimeServerReplayFence?: RuntimeServerReplayFence;
  /** Full host-to-sandbox workspace sync. Override only in focused bridge tests. */
  pushWorkspace?: typeof pushWorkspaceToSandbox;
  /** Complete bounded restore for a persistent Vercel sandbox before provider execution. */
  restorePersistentWorkspace?: typeof restorePersistentWorkspaceToSandbox;
  /** Full sandbox-to-host workspace sync. Override only in focused bridge tests. */
  pullWorkspace?: typeof pullWorkspaceFromSandbox;
  /** Digest-gated provider capability seed. Override only in focused lease tests. */
  seedSandboxCapabilities?: typeof seedSandboxCapabilities;
  /**
   * Re-check billing quota right before provisioning a sandbox. The enqueue gate
   * (agent-message.ts) blocks a $0 user, but sandbox compute is POST-paid, so a
   * balance depleted between enqueue and dequeue (a concurrent turn, a backlog)
   * would still spin up a billed microVM. Optional — unset (billing off) leaves
   * the enqueue gate as the only check. Wired from billingService.checkQuota.
   */
  checkQuota?: (
    userId: string,
    teamId: string | null,
  ) => Promise<{
    allowed: boolean;
    blockReason?: string;
    remainingUsd?: number | null;
    /** Set when a free trial decided the verdict; its turns stop without a check-in (AWE-225). */
    trial?: { refillsAt: Date; endsAt?: Date; ceilingCents?: number };
  }>;
  /** Optional DB pool for default runtime skill binding resolution. */
  pool?: PgPool;
  /**
   * Re-checks, at pickup, a project-chat post queued behind this chat's turn:
   * its requester may still post here. Defaults to the database check; absent a
   * database it refuses, so the post never runs unchecked.
   */
  authorizeQueuedAgentPost?: (input: {
    targetTaskId: string;
    messageId: string;
    queuedAgentPost: unknown;
    text: string;
    route: PostRoute;
  }) => Promise<boolean>;
  /** Actor-authorized saved-skill catalog materializer. Override only in focused worker tests. */
  availableSavedSkillCatalogMaterializer?: typeof materializeAvailableRuntimeManualSkills;
  /**
   * Production-owned completion transaction. It must persist final assistant
   * replies with their settlement receipt; test workers intentionally omit it.
   */
  commitTurnProviderReply?: (input: {
    sessionId: string;
    turnId: string;
    messages: readonly AgentEventEnvelope[];
    receipt: WorkspaceSettlementReceipt;
    settlementHook?: (
      client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
      assistantText: string,
    ) => Promise<string>;
  }) => Promise<void>;
  /** Durable provider-rerun evidence. Production defaults to the shared DB pool. */
  turnFailureStore?: TurnFailureStore;
  /** Settlement seams. Production uses the durable store and the recovery runner. */
  claimSettlementResume?: typeof claimTurnSettlementResume;
  markSettlementPending?: typeof markTurnSettlementPending;
  loadSettlement?: typeof loadTurnSettlement;
  resumeSettlement?: typeof resumeTurnSettlement;
  retireExhaustedSettlement?: typeof retireExhaustedTurnSettlement;
  /** Dedicated bounded pool for long-lived runtime advisory-lock sessions. */
  runtimeTurnLockPool?: Pick<PgPool, "connect">;
  /** Dedicated pool for the shorter App Runtime lock nested inside the runtime-task lock. */
  appRuntimeOperationLockPool?: Pick<PgPool, "connect">;
  /** Explicit operator assertion required for process-local host personal-auth lifecycle ownership. */
  hostPersonalAuthSingleWorkerAttested?: boolean;
  /** Personal Claude/Codex root-turn selection and credential lifecycle; the child methods run a sub-agent on its proxy. */
  providerAuthRuntime?: Pick<ProviderAuthRuntime, "finalize" | "materialize" | "resolveSelection"> &
    Partial<Pick<ProviderAuthRuntime, "hasChildProxy" | "materializeChildProxy">>;
  retirePersistentRuntimeAfterCredentialReleaseFailure?: (
    input: ProviderAuthRuntimeRetirementInput,
  ) => Promise<"retired" | "pending">;
  /** Seeds project context into the host cwd before provider execution. Override only in focused tests. */
  seedWorkspace?: typeof seedWorkspaceFromTask;
  /** Runtime server inventory lookup for project-attached persistent execution. */
  runtimeServerStore?: Pick<RuntimeServerStore, "getActiveProjectAttachmentWithServer" | "getProjectRuntimeServer"> &
    Partial<Pick<RuntimeServerStore, "getServer" | "updateServer">>;
  /** Audit row writer for observed runner reachability failures. */
  runtimeEventStore?: Pick<RuntimeEventStore, "append">;
  /** Issues scoped runner tokens for DigitalOcean runtime command transport. */
  runtimeTokenStore?: RuntimeTokenStore;
  cursorIssuerLifecycleStore?: CursorIssuerLifecycleQuery;
  evictCursorJwtIssuer?: (issuer: CursorJwtIssuer, sandboxName: string) => Promise<number>;
  /** Focused-test scheduler for deterministic Cursor issuer-lease failures. */
  cursorIssuerHeartbeatScheduler?: CursorIssuerHeartbeatScheduler;
  /** Test seam for the DigitalOcean runner RPC transport. Production uses fetch. */
  runtimeRunnerTransport?: RunnerRpcTransport;
  /** Focused-test override for bounded DigitalOcean turn serialization. */
  runtimeTurnLockWaitMs?: number;
  /** Focused-test override for DigitalOcean turn-lock polling cadence. */
  runtimeTurnLockPollMs?: number;
  /** Runs after provider success, before status flips back to idle. */
  onSuccessfulTurn?: (input: AgentSuccessfulTurnInput) => Promise<AgentSuccessfulTurnResult | null>;
  /** Retains non-deleted provider writes after a terminal provider error; never finalizes an artifact. */
  onFailedTurnWorkspaceWrites?: (
    input: AgentFailedTurnWorkspaceWritesInput,
    // biome-ignore lint/suspicious/noConfusingVoidType: existing callbacks intentionally return no receipt.
  ) => Promise<WorkspaceSyncResult | null | void>;
  /** Provider-free redelivery uses the same canonical project projection as the live path. */
  onSettlementRecoveryWorkspace?: (
    input: SettlementRecoveryWorkspaceInput,
    // biome-ignore lint/suspicious/noConfusingVoidType: existing callbacks intentionally return no receipt.
  ) => Promise<WorkspaceSyncResult | null | void>;
  /** Runs after every turn; scheduled repairs carry execution-wide usage to the terminal callback. */
  onTurnSettled?: (input: {
    session: AgentSession;
    payload: AgentTurnJobPayload;
    usage: AgentTurnUsageSnapshot | null;
    terminalStatus: AgentSessionStatus;
    failed: boolean;
    pushTransition: PushTerminalTransition;
    error?: string;
  }) => Promise<void>;
  /** Crash-owner handoff after the shared terminal CAS commits. */
  onPushTerminalTransition?: (transition: Extract<PushTerminalTransition, { flipped: true }>) => Promise<void>;
  /** Deprecated test/back-compat seam; production status mirroring uses store.finalizeWithTask. */
  syncTaskStatus?: (input: { taskId: string; sessionStatus: AgentSessionStatus }) => Promise<void>;
  /** What to do with non-agent jobs from the shared queue. Default keeps legacy v1 coexistence behavior. */
  unknownJobStrategy?: "nack" | "ack";
  /** Poll interval for in-memory/back-compat queues without blocking dequeue. Default 250. */
  pollMs?: number;
  /** Focused-test override for the bounded personal Codex contention wait. */
  personalCodexContentionMaxWaitMs?: number;
  /** Focused-test override for the personal Codex contention retry cadence. */
  personalCodexContentionRetryDelayMs?: number;
  /** Focused-test clock for durable contention deadlines. */
  now?: () => number;
  /** Max no-progress interval inside one provider/tool stream before failing the turn. 0 disables the guard. */
  turnIdleTimeoutMs?: number;
  /**
   * Max agent turns to run simultaneously. The worker spawns this many
   * independent consumer loops; each runs `dequeue → runOne → ack/nack`.
   * `QueueManager.hasCapacity()` (global_max_active) is the hard ceiling on
   * total in-flight jobs, so the queue and the consumer count must agree —
   * both are derived from `config.workerConcurrency` in main.ts. Default 1
   * preserves the historical single-consumer behavior for tests / callers
   * that don't opt in.
   *
   * SAFETY: N concurrent agent turns means N concurrent Claude/Codex SDK
   * subprocesses + N concurrent DB query streams. Before raising this in
   * production, validate Anthropic rate-limit budget, postgres
   * max_connections (pool.max must exceed N — see db/pool.ts), and memory
   * headroom. Ramp from a low value while monitoring; do not jump straight
   * to the configured maximum.
   */
  concurrency?: number;
  /**
   * Runaway-turn guard. After `maxConsecutiveTurnFailures` consecutive failed
   * turns (no success in between) the worker stops re-running the session —
   * it archives it with a recoverable error instead of executing another
   * (expensive) turn. This is the one that catches a re-run loop, and it stays
   * armed by default. `maxSessionTurns` counts turns regardless of outcome and
   * defaults off: a healthy session gets as many turns as the work needs. 0
   * disables a limit. Wired from config in main.ts. Counters live in
   * agent_sessions (migration 100).
   */
  maxConsecutiveTurnFailures?: number;
  maxDeliveryAttempts?: number;
  maxSessionTurns?: number;
  /** Fraction of the selected model's context window at which auto-compaction runs. */
  autoCompactWindowFraction?: number;
  /** Cheap model used to summarize a transcript during compaction. */
  compactSummaryModel?: string;
  compactSummarize?: Parameters<typeof compactAgentSessionAutomatically>[0]["summarize"];
  compactionLogger?: Pick<Logger, "info">;
  /** Legacy internal admin-alert thresholds. They never stop a turn or emit user UI. */
  sessionCostWarnUsd?: number;
  sessionCostHardUsd?: number;
  /** Durable DB-derived budget guard. Production wires this from the shared pool. */
  sessionBudgetGuard?: DurableSessionBudgetGuard;
  /** Creates the server-owned Continue/Wrap up question after a budget pause. */
  requestBudgetDecision?: (input: {
    sessionId: string;
    taskId: string;
    snapshot: BudgetPauseSnapshot;
  }) => Promise<void>;
}

type TurnProviderReplyCommit = Parameters<NonNullable<AgentWorkerDeps["commitTurnProviderReply"]>>[0];

export interface AgentWorkerStopOptions {
  /**
   * Max ms to wait for the in-flight turn (if any) to settle after the
   * AbortController fires. The 8000 default is for callers with no shutdown
   * budget of their own; `main.ts` passes its own share of the Compose grace.
   */
  drainTimeoutMs?: number;
}

export interface AgentWorker {
  start(): void;
  /**
   * Stop claiming jobs and wait up to `graceMs` for in-flight turns to finish
   * on their own. Never aborts: a turn still running at the deadline is left
   * for `stop()`. Unclaimed jobs stay queued for the next worker.
   */
  finishInFlightTurns(graceMs: number): Promise<"done" | "timeout">;
  /** Worker boot: re-arm every running project VM's idle timer from the DB (a restart lost them). */
  rearmProjectVmIdleTimers(): Promise<number>;
  stop(options?: AgentWorkerStopOptions): Promise<void>;
  /** Number of jobs processed since `start()`. Useful in tests. */
  readonly processed: number;
  /** Turns running right now; shutdown logs it before and after the turn grace. */
  readonly inFlightTurns: number;
}

export interface AgentWorkerDrainTimerHandle {
  unref?: () => void;
}

export interface AgentWorkerDrainTimers {
  set: (callback: () => void, delayMs: number) => AgentWorkerDrainTimerHandle;
  clear: (handle: AgentWorkerDrainTimerHandle) => void;
}

const agentWorkerDrainTimers: AgentWorkerDrainTimers = {
  set: (callback, delayMs) => setTimeout(callback, delayMs),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Bound graceful shutdown without leaving the losing timeout alive after a
 * successful drain. Test reruns create and stop many workers in one process,
 * so retaining each timeout needlessly keeps timer resources active.
 */
export async function awaitAgentWorkerDrain(
  loops: readonly Promise<void>[],
  drainTimeoutMs: number,
  timers: AgentWorkerDrainTimers = agentWorkerDrainTimers,
): Promise<"done" | "timeout"> {
  let timerHandle: AgentWorkerDrainTimerHandle | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timerHandle = timers.set(() => resolve("timeout"), drainTimeoutMs);
    timerHandle.unref?.();
  });
  const allDone = Promise.allSettled(loops).then(() => "done" as const);
  try {
    return await Promise.race([allDone, timeout]);
  } finally {
    if (timerHandle) timers.clear(timerHandle);
  }
}

/**
 * Helper: enqueue a turn from `agent-message.ts`.
 *
 * QueueJob has no `type` field, so we tag v2 jobs via
 * `payload.kind = AGENT_TURN_JOB_TYPE`. The worker filters on that
 * discriminator and re-enqueues anything else for v1 consumers.
 *
 * `run_id` is reused to carry the chat session id — semantically
 * wrong but cheap, and Phase 3 will replace the v1 schema anyway.
 */
export async function enqueueAgentTurn(queue: QueueManager, payload: AgentTurnJobPayload): Promise<void> {
  const job: QueueJob = {
    id: payload.messageId,
    run_id: payload.sessionId,
    session_key: `agent:${payload.sessionId}`,
    priority: "normal",
    payload: { kind: AGENT_TURN_JOB_TYPE, ...payload } as unknown as Record<string, unknown>,
    created_at: new Date(),
  };
  await queue.enqueue(job);
}

export interface AcceptedQueuedAgentTurnReplay {
  sessionId: string;
  messageId: string;
  queued: true;
}

export interface QueuedAgentTurnReceipt {
  taskId: string;
  sessionId: string;
  messageId: string;
  createdAt: Date;
}

export async function findQueuedAgentTurn(
  queue: QueueManager,
  messageId: string,
): Promise<QueuedAgentTurnReceipt | null> {
  if (!queue.getJob) throw new Error("agent queue lookup is unavailable");
  const job = await queue.getJob(messageId);
  if (!job) return null;
  const payload = job.payload;
  const taskId = typeof payload.taskId === "string" ? payload.taskId : null;
  const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : null;
  if (
    taskId &&
    sessionId &&
    job.id === messageId &&
    job.run_id === sessionId &&
    job.session_key === `agent:${sessionId}` &&
    payload.kind === AGENT_TURN_JOB_TYPE &&
    payload.messageId === messageId &&
    Object.hasOwn(payload, "queuedUserMessage")
  ) {
    return { taskId, sessionId, messageId, createdAt: job.created_at };
  }
  return null;
}

export async function findAcceptedAgentTurn(
  queue: QueueManager,
  input: { taskId: string; messageId: string },
): Promise<AcceptedQueuedAgentTurnReplay | null> {
  const queued = await findQueuedAgentTurn(queue, input.messageId);
  return queued?.taskId === input.taskId
    ? { sessionId: queued.sessionId, messageId: queued.messageId, queued: true }
    : null;
}

/** Apply the exact prompt-skill snapshot owned by an accepted queue payload. */
export async function bindQueuedPromptSkillSnapshots(pool: PgPool, payload: AgentTurnJobPayload): Promise<void> {
  await bindPromptSkillSnapshots(pool, payload.messageId, payload.queuedUserSkillBindings ?? []);
}

export function createAgentWorker(deps: AgentWorkerDeps): AgentWorker {
  const pollMs = deps.pollMs ?? 250;
  const unknownJobStrategy = deps.unknownJobStrategy ?? "nack";
  const concurrency = Math.max(1, Math.floor(deps.concurrency ?? 1));
  // Runaway-turn guard (prod 2026-05-27). 0 disables a limit.
  const maxConsecutiveFailures = Math.max(0, deps.maxConsecutiveTurnFailures ?? 3);
  const maxDeliveryAttempts = Math.max(0, deps.maxDeliveryAttempts ?? DEFAULT_MAX_DELIVERY_ATTEMPTS);
  const personalCodexContentionMaxWaitMs = Math.max(
    0,
    deps.personalCodexContentionMaxWaitMs ?? PERSONAL_CODEX_CONTENTION_MAX_WAIT_MS,
  );
  const personalCodexContentionRetryDelayMs = Math.max(
    1,
    deps.personalCodexContentionRetryDelayMs ?? PERSONAL_CODEX_CONTENTION_RETRY_DELAY_MS,
  );
  const now = deps.now ?? Date.now;
  const turnFailureStore = deps.turnFailureStore ?? (deps.pool ? createTurnFailureStore(deps.pool) : null);
  const turnRetryCoordinator = createTurnRetryCoordinator(turnFailureStore);
  // A new chat's first turn whose Instant Read runs beside it, by session.
  const instantReadTurnsBySession = new Map<string, InstantReadTurn>();
  const {
    appendSyntheticWorkerError,
    appendTaskVmRecoveryLifecycle,
    appendRuntimePreparationLifecycle,
    appendTerminalLifecycle,
    appendProviderAuthTerminalFailure,
    settleFailureStreak,
  } = createAgentWorkerLifecycle({
    store: deps.store,
    bus: deps.bus,
    log,
    serializeSeqWrite: (sessionId, write) => {
      const instantReadTurn = instantReadTurnsBySession.get(sessionId);
      return instantReadTurn ? instantReadTurn.exclusiveSeqWrite(write) : write(0);
    },
  });
  const taskVmRecovery = createAgentWorkerTaskVmRecovery({
    loadMessages: (sessionId) => deps.store.loadMessages(sessionId),
    append: appendTaskVmRecoveryLifecycle,
    warn: (message, fields) => log.warn(message, fields),
  });
  const terminalSettlementContext = {
    owner: "worker",
    store: deps.store,
    syncTaskStatus: deps.syncTaskStatus,
    onPushTerminalTransition: deps.onPushTerminalTransition,
    publishEnvelope: (envelope) => deps.bus.publish(envelope),
    recordActivation: deps.pool ? (input) => recordActivation(deps.pool as PgPool, input) : null,
    log,
  } satisfies WorkerTerminalSettlementContext;
  const reportRunnerUnreachable = deps.runtimeServerStore?.updateServer
    ? createRunnerUnreachableWriteBack({
        serverStore: { updateServer: deps.runtimeServerStore.updateServer.bind(deps.runtimeServerStore) },
        eventStore: deps.runtimeEventStore,
      })
    : undefined;
  const maxSessionTurns = Math.max(0, deps.maxSessionTurns ?? 0);
  const autoCompactWindowFraction = deps.autoCompactWindowFraction ?? 0.9;
  const compactSummaryModel = deps.compactSummaryModel;
  // Per-session cost guardrail. The guard latches WARN/OVER once per session, so
  // one worker-level instance spans every turn of every session. 0 = disabled.
  const sessionCostWarnUsd = Math.max(0, deps.sessionCostWarnUsd ?? 0);
  const sessionCostHardUsd = Math.max(0, deps.sessionCostHardUsd ?? 0);
  const sessionCostGuardEnabled = sessionCostWarnUsd > 0 || sessionCostHardUsd > 0;
  const sessionCostGuard = createSessionCostGuard({ warnUsd: sessionCostWarnUsd, hardUsd: sessionCostHardUsd });
  const turnIdleTimeoutMs = Math.max(0, Math.floor(deps.turnIdleTimeoutMs ?? 0));
  const sandboxTurnUsageContext = new Map<string, UsageContext>();
  const sandboxLastUsageContext = new Map<string, UsageContext>();
  const sandboxLeaseManager =
    deps.sandboxLeaseManager ??
    createSandboxWarmLeaseManager({
      ...createSandboxLeaseUsageRecorders({
        costAggregator: deps.costAggregator,
        log,
        turnUsageContexts: sandboxTurnUsageContext,
        sessionUsageContexts: sandboxLastUsageContext,
        onStopped: (taskId) => appRuntimeKeepalive.stopRegisteredAppRuntimeTimeoutKeepalive(taskId),
      }),
      onStopError: ({ taskId, error }) => {
        // recordTeardownFailure() itself logs (see sandbox/metrics.ts) — an
        // extra log.warn() here previously double-logged every failure.
        recordTeardownFailure({ taskId, error: error instanceof Error ? error.message : String(error) });
      },
      // Another worker may be running or have parked this task's sandbox since it went idle here.
      idleDestroyGuard:
        deps.pool && deps.runtimeTurnLockPool
          ? createWarmLeaseIdleDestroyGuard({ lockPool: deps.runtimeTurnLockPool, queryPool: deps.pool })
          : undefined,
    });
  const projectVmLeases =
    deps.projectVmLeases ??
    createProjectVmLeases({
      lockPool: {
        connect: async () => {
          if (!deps.runtimeTurnLockPool) throw new Error("Project VM lifecycle locks require PostgreSQL");
          return (await deps.runtimeTurnLockPool.connect()) as unknown as RuntimeTurnLockClient;
        },
      },
      db: {
        query: async (sql, params) => {
          if (!deps.pool) throw new Error("Project VM state requires PostgreSQL");
          return deps.pool.query(sql, params);
        },
      },
      snapshotId: () => loadConfigSafe().sandboxBaseSnapshotId ?? null,
      egressAllowDomains: () => sandboxEgressAllowDomains(),
      ...createProjectVmUsageRecorders({
        costAggregator: deps.costAggregator,
        log,
        turnUsageContexts: sandboxTurnUsageContext,
        sessionUsageContexts: sandboxLastUsageContext,
        ...(deps.pool ? { loadSessionUsageContext: createSessionUsageContextLoader(deps.pool), pool: deps.pool } : {}),
      }),
      ...(deps.projectDrive
        ? {
            beforeDestroy: deps.projectDrive.refreshBeforeDestroy,
            onComputerStatus: deps.projectDrive.publishComputerStatus,
          }
        : {}),
    });
  deps.projectDrive?.bind(projectVmLeases);
  configureSealedPolicyRevocation(deps.pool ? { pool: deps.pool, leases: projectVmLeases } : null);
  let stopped = false;
  let processed = 0;
  const hostProviderAuthContainment = createHostProviderAuthContainmentManager();
  /**
   * One promise per consumer loop. stop() awaits ALL of them so every
   * in-flight turn drains, not just the most-recently-started one.
   */
  let loopPromises: Promise<void>[] = [];
  let idleWaitAbortController = new AbortController();
  /**
   * AbortControllers of every currently-executing turn (one per concurrent
   * consumer). stop() aborts all of them at SIGTERM so the existing abort
   * path (loop.ts → setStatus("interrupted")) cleans up each row before the
   * container dies. Each runOne adds its controller on start and removes it
   * in `finally` — keyed by identity, so a turn that finishes early never
   * drops a still-running peer's controller.
   */
  const activeAbortControllers = new Set<AbortController>();
  async function expireDeferredForArchive(sessionId: string): Promise<void> {
    const compactionPool = deps.pool;
    if (!compactionPool) return;
    const pending = await getDeferredCompactionRequest(compactionPool, sessionId);
    if (!pending) return;
    const expired = await finalizeDeferredCompactionTerminal(compactionPool, {
      sessionId,
      requestId: pending.requestId,
      code: CONTEXT_COMPACTION_ERROR_CODES.expired,
      reason: "session_archived",
      message: "Scheduled context compaction expired because the conversation was archived.",
      createdAt: new Date(),
      finalStatus: "archived",
      turnContinued: false,
    });
    let reason: string | null = expired.outcome === "committed" ? "session_archived" : "claim_lost";
    if (expired.outcome === "committed") {
      try {
        deps.bus.publish(expired.event);
      } catch {
        reason = "publish_failed";
      }
    }
    (deps.compactionLogger ?? log).info(CONTEXT_COMPACTION_OUTCOME_LOG, {
      session_id: sessionId,
      trigger: "deferred",
      outcome: expired.outcome === "committed" ? "expired" : "lost_claim",
      reason,
    });
  }

  async function archiveRunawayWithDeferredExpiry(sessionId: string): Promise<void> {
    const compactionPool = deps.pool;
    if (!compactionPool) return;
    const archived = await archiveSessionWithDeferredCompactionExpiry(compactionPool, sessionId, new Date());
    if (archived.outcome !== "archived" || !archived.event) return;
    let reason = "session_archived";
    try {
      deps.bus.publish(archived.event);
    } catch {
      reason = "publish_failed";
    }
    (deps.compactionLogger ?? log).info(CONTEXT_COMPACTION_OUTCOME_LOG, {
      session_id: sessionId,
      trigger: "deferred",
      outcome: "expired",
      reason,
    });
  }

  async function requestBudgetDecision(sessionId: string, taskId: string): Promise<void> {
    if (!deps.requestBudgetDecision) {
      throw new Error("Session budget pause requires a decision-question handler");
    }
    const messages = await deps.store.loadMessages(sessionId);
    await deps.requestBudgetDecision({
      sessionId,
      taskId,
      snapshot: buildBudgetPauseSnapshot(messages),
    });
    await deps
      .syncTaskStatus?.({ taskId, sessionStatus: "awaiting_user" })
      .catch((err) => log.warn("syncTaskStatus failed", { session_id: sessionId, error: String(err) }));
  }

  function observeAdminCost(sessionId: string, cumulativeUsd: number): void {
    const level = sessionCostGuard.observe(sessionId, cumulativeUsd);
    if (level === "ok") return;
    log.warn("session cost admin threshold crossed", {
      event: "session_cost_admin_threshold",
      session_id: sessionId,
      threshold_level: level,
      cumulative_usd: cumulativeUsd,
      threshold_usd: level === "over" ? sessionCostHardUsd : sessionCostWarnUsd,
    });
  }

  /**
   * A refused provider replay is a safety action taken because the turn already
   * failed. Record it as a bounded secondary so it can never be mistaken for,
   * or overwrite, the turn's first cause.
   */
  async function recordReplayRefusalBesideBridgeDiagnosis(job: ClaimedQueueJob, error: unknown): Promise<void> {
    if (!(error instanceof SandboxProviderReplayRefusedError)) return;
    const payload = job.payload as Partial<AgentTurnJobPayload>;
    if (!deps.pool || typeof payload.sessionId !== "string" || typeof payload.messageId !== "string") return;
    await recordWorkspaceBridgeSecondaryAction(deps.pool, {
      sessionId: payload.sessionId,
      turnId: payload.messageId,
      action: "provider_replay_refused",
    }).catch((e) => log.warn("replay refusal record failed", { job_id: job.id, error: String(e) }));
  }

  /** Whether this exact turn durably owes its workspace save (`settlement_pending`). */
  async function turnOwesWorkspaceSave(turn: { sessionId: string; turnId: string }): Promise<boolean> {
    if (!deps.pool) return false;
    return (await (deps.loadSettlement ?? loadTurnSettlement)(deps.pool, turn))?.state === "settlement_pending";
  }
  // What a settlement that ends a turn on the spot (a user Stop, the final
  // delivery) needs to free the sandbox that turn left `deferred`. Only the
  // per-chat warm lease parks a turn `deferred`; a project VM finish always detaches.
  const settledTurnLeaseDeps = {
    context: terminalSettlementContext,
    log,
    leaseManager: sandboxLeaseManager,
    settlementOwed: turnOwesWorkspaceSave,
  };

  async function runOne(
    payload: AgentTurnJobPayload,
    job: ClaimedQueueJob,
    ac: AbortController,
  ): Promise<TurnDisposition> {
    const { sessionId, taskId } = payload;
    // The root user message is the durable turn identity. Queue delivery attempts
    // are transport metadata and must never mint a second terminal transcript.
    const terminalDeliveryId = payload.messageId;
    await hostProviderAuthContainment.recover();
    // Diagnostics are observability: a bridge failure must never become a
    // differently-shaped failure because its record could not be written.
    const recordBridgeDiagnosis = (error: unknown): Promise<unknown> =>
      recordTurnBridgeDiagnosis(deps.pool, { sessionId, turnId: payload.messageId, error }).catch((e) =>
        log.warn("bridge diagnosis record failed", { session_id: sessionId, task_id: taskId, error: String(e) }),
      );
    const turnStartedAt = now();
    const timingMarks = createTurnTimingMarks();
    timingMarks.mark(TURN_TIMING_FIELD_NAMES.queueWaitMs, Math.max(0, now() - job.created_at.getTime()));
    const session = await deps.store.getById(sessionId);
    if (!session) {
      log.warn("agent-turn job missing session", { session_id: sessionId, task_id: taskId });
      return { kind: "no_durable_state", reason: "session_missing" };
    }
    // Read once here: a Stop pressed after pickup must cancel a Studio-cut continuation.
    const pickupStopGeneration = agentSessionStopGeneration(session);
    if (session.task_id !== taskId) {
      log.error("agent-turn job session/task mismatch", {
        session_id: sessionId,
        payload_task_id: taskId,
        session_task_id: session.task_id,
      });
      try {
        const settlement = await settleTurnTerminally(terminalSettlementContext, {
          kind: "pre_provider_abort",
          turnId: terminalDeliveryId,
          sessionId,
          taskId: session.task_id,
          error: { message: "This queued turn did not belong to its session task." },
        });
        if (!settlement.ackSafe) throw new Error("Session/task mismatch terminal bundle is not durable");
        return { kind: "settled" };
      } catch (error) {
        log.error("failed to settle agent-turn session/task mismatch", {
          session_id: sessionId,
          payload_task_id: taskId,
          session_task_id: session.task_id,
          error: String(error),
        });
        return { kind: "requeued", authoritativeTaskId: session.task_id };
      }
    }
    // Drop a delivery a Stop or a newer turn already superseded (see queued-delivery-guard.ts).
    const deliveryTranscript = queuedDeliveryNeedsTranscript(payload, session)
      ? await deps.store.loadMessages(sessionId)
      : [];
    const delivery = decideQueuedDelivery({
      payload,
      session,
      attempts: job.attempts ?? 0,
      messages: deliveryTranscript,
    });
    // The guard refuses provider delivery only. A stopped or superseded turn
    // that durably owes its workspace save still gets that provider-free save
    // from its retained sandbox below; then it ends here like any skip (#2509).
    let skippedDeliveryOwesSave = false;
    if (delivery.kind === "skip") {
      const owesSave = await turnOwesWorkspaceSave({ sessionId, turnId: payload.messageId }).catch((error: unknown) => {
        log.warn("owed-save read failed for a skipped delivery", { session_id: sessionId, error: String(error) });
        return null;
      });
      // Uncharged: a charged retry raises `attempts`, which the guard reads, and
      // could turn this skip into a run on the next delivery.
      if (owesSave === null) return { kind: "deferred", mode: "stop_unwind" };
      if (!owesSave) {
        log.info(delivery.reason, { session_id: sessionId, task_id: taskId, ...delivery.fields });
        // Nothing redelivers a skipped turn: end the sandbox an earlier crashed
        // delivery of it left `deferred`, or the next message is refused.
        await retireSettledTurnLease(settledTurnLeaseDeps, payload, "skipped turn");
        return { kind: "settled" };
      }
      skippedDeliveryOwesSave = true;
    }
    if (!skippedDeliveryOwesSave) {
      const earlier = await earlierQueuedDelivery({
        payload,
        session,
        loadMessages: async () =>
          deliveryTranscript.length > 0 ? deliveryTranscript : deps.store.loadMessages(sessionId),
        queuedJob: (jobId) => {
          if (!deps.queue.getQueuedJob) throw new Error("agent queue lookup is unavailable");
          return deps.queue.getQueuedJob(jobId);
        },
      }).catch((error: unknown) => {
        // Unknown is not "nothing ahead": taking the chat over an earlier turn strands it.
        log.warn("could not read whether this chat's earlier turn is still queued; waiting", {
          session_id: sessionId,
          error: String(error),
        });
        return "unknown";
      });
      if (earlier) {
        log.info("waiting behind this chat's earlier queued turn", {
          session_id: sessionId,
          task_id: taskId,
          message_id: payload.messageId,
          earlier_message_id: earlier,
        });
        return { kind: "deferred", mode: "earlier_turn", delayMs: EARLIER_TURN_WAIT_DELAY_MS };
      }
    }
    // A post another chat's agent queued behind this chat's turn was authorized
    // when it was queued; the person who asked may have lost access since.
    if (payload.queuedAgentPost !== undefined && !skippedDeliveryOwesSave) {
      const pool = deps.pool;
      const authorize =
        deps.authorizeQueuedAgentPost ??
        (pool
          ? (input: {
              targetTaskId: string;
              messageId: string;
              queuedAgentPost: unknown;
              text: string;
              route: PostRoute;
            }) => queuedProjectChatPostAllowed(pool, input)
          : async () => false);
      const allowed = await authorize({
        targetTaskId: taskId,
        messageId: payload.messageId,
        queuedAgentPost: payload.queuedAgentPost,
        text: payload.queuedUserMessage ?? "",
        // The route this turn runs, as resolved below: a model pinned on the job wins over the session's.
        route: { provider: session.provider, requested_model: payload.model ?? session.requested_model ?? null },
      });
      if (!allowed) {
        log.info("queued project chat post dropped: its requester can no longer post here", {
          session_id: sessionId,
          task_id: taskId,
        });
        return { kind: "settled" };
      }
    }
    if (delivery.kind === "run_after_studio_cut") {
      log.info("running a queued message after Studio cut off the previous turn", {
        session_id: sessionId,
        task_id: taskId,
      });
    }
    // A server-authored repair continuation from a pre-change worker. Nothing
    // queues one any more, so redelivering it must close it out rather than run
    // a provider turn nobody asked for. This sits above every sandbox, token,
    // provider, filesystem, and billing path so the drain cannot reach them.
    if (isLegacyDomainFollowUpTurn(payload)) {
      // Refusing to run it never depends on the database, but closing out its
      // durable state does — and a drain that could not finish must not return
      // normally, because the caller acknowledges the job on return and this row
      // has no other producer left to re-queue it. Failing here hands the job
      // back to the delivery-retry path, which is the only real "later drain".
      if (!deps.pool) throw new Error(LEGACY_DOMAIN_FOLLOW_UP_DRAIN_UNAVAILABLE);
      const outcome = await drainLegacyDomainFollowUp(deps.pool, {
        sessionId,
        taskId,
        turnId: payload.messageId,
      });
      log.info("legacy domain follow-up drained", { session_id: sessionId, task_id: taskId, outcome });
      return { kind: "settled" };
    }

    // Settlement redelivery can pull and project canonical files before the
    // normal turn metadata read below. Resolve its project scope first so it
    // contends on the same cross-chat fence as every live writer.
    let taskProjectId: string | null = null;
    let taskWorkspaceRolloutState: ProjectWorkspaceRolloutState | null = null;
    if (deps.pool) {
      const projectRow = await deps.pool.query<{ project_id: string | null }>(
        `SELECT project_id FROM tasks WHERE id = $1`,
        [taskId],
      );
      taskProjectId = projectRow.rows[0]?.project_id ?? null;
    }

    if (session && deps.pool) {
      const settlementProjectVmId =
        taskProjectId &&
        (deps.useVercelSandbox ?? loadConfigSafe().useVercelSandbox === true) &&
        resolveClaimedWorkspaceMode(taskId, taskProjectId, session.cwd_path) === "project"
          ? taskProjectId
          : null;
      const settlementLeaseManager = settlementProjectVmId
        ? projectVmLeases.managerFor(settlementProjectVmId)
        : sandboxLeaseManager;
      // A Drive turn settles from the Drive: no host pull and no project tree key.
      const settlementOnDrive =
        settlementProjectVmId && deps.projectDrive
          ? await deps.projectDrive.isProjectOnDrive(settlementProjectVmId)
          : false;
      const settlementPresent = await (deps.loadSettlement ?? loadTurnSettlement)(deps.pool, {
        sessionId,
        turnId: payload.messageId,
      }).catch((error) => {
        log.warn("settlement presence read failed", { session_id: sessionId, error: String(error) });
        return "read_failed" as const;
      });
      if (settlementPresent === "read_failed") return { kind: "requeued" };
      if (settlementPresent) {
        // Counted attempts drive the requeue backoff; an archived chat or project never gets a VM.
        let settlementResumeAttempts = 0;
        const acquireUnlessArchived =
          (acquire: typeof acquireSettlementSandbox): typeof acquireSettlementSandbox =>
          async (checkout) => {
            await assertSettlementProjectActive(deps.pool as PgPool, taskId);
            return acquire(checkout);
          };
        const recoveryOutcome = await handleSettlementRedelivery({
          ...(deps.runtimeTurnLockPool
            ? {
                connect: async () => (await deps.runtimeTurnLockPool?.connect()) as unknown as RuntimeTurnLockClient,
              }
            : {}),
          sessionId,
          taskId,
          projectId: taskProjectId,
          projectVmProjectId: settlementProjectVmId,
          projectOnDrive: settlementOnDrive,
          signal: ac.signal,
          waitMs: deps.runtimeTurnLockWaitMs,
          pollMs: deps.runtimeTurnLockPollMs,
          log,
          claim: () =>
            (deps.claimSettlementResume ?? claimTurnSettlementResume)(deps.pool as PgPool, {
              sessionId,
              turnId: payload.messageId,
            }),
          resume: async (claim) => {
            settlementResumeAttempts = claim.resumeAttempts;
            const retainedRecovery = createWarmLeaseSettlementRecovery({
              manager: settlementLeaseManager,
              sessionId,
              taskId,
            });
            const pullStillOwed = claim.receipt?.pull.status === "pending" || claim.receipt == null;
            let recoveryChatContextRoot: string | null = null;
            if (pullStillOwed) {
              try {
                recoveryChatContextRoot = await (
                  deps.resolveSettlementChatContext ?? resolveExistingChatContextForTaskWorkspace
                )(deps.pool as PgPool, taskId, session.cwd_path, { requireInitializedProjectContext: true });
              } catch (error) {
                log.warn("settlement chat context resolution failed", {
                  session_id: sessionId,
                  task_id: taskId,
                  error: String(error),
                });
                return false;
              }
            }
            try {
              const result = await (deps.resumeSettlement ?? resumeTurnSettlement)({
                pool: deps.pool as PgPool,
                sessionId,
                turnId: payload.messageId,
                taskId,
                projectId: taskProjectId,
                workspaceDir: session.cwd_path,
                chatContextRoot: recoveryChatContextRoot,
                snapshotId: loadConfigSafe().sandboxBaseSnapshotId ?? null,
                receipt: claim.receipt,
                acquire: acquireUnlessArchived(retainedRecovery.acquire),
                release: retainedRecovery.release as never,
                publishTurnNotice: (notice) =>
                  appendSyntheticAssistantMessage({
                    store: deps.store,
                    bus: deps.bus,
                    sessionId,
                    turnId: terminalDeliveryId,
                    text: notice,
                  }),
                publishEnvelope: (envelope) => deps.bus.publish(envelope),
                projectOnDrive: settlementOnDrive,
                settleWorkspace: deps.onSettlementRecoveryWorkspace
                  ? async ({ mode, touchedFiles, wholeProject }) => {
                      // A Drive turn lands in Files from the Drive, never from this host copy.
                      if (settlementProjectVmId && deps.projectDrive && settlementOnDrive) {
                        return settleProjectDriveTurnFromMirror(deps.projectDrive, {
                          projectId: settlementProjectVmId,
                          touchedFiles,
                          wholeProject,
                          publisher: { taskId, sessionId },
                          autoPublish: mode !== "failed",
                        });
                      }
                      return deps.onSettlementRecoveryWorkspace?.({
                        session,
                        payload,
                        chatContextRoot: recoveryChatContextRoot,
                        touchedFiles,
                        mode,
                        timingMarks,
                      });
                    }
                  : undefined,
                signal: ac.signal,
              });
              await retainedRecovery.finishRetained();
              return result !== null;
            } catch (error) {
              log.warn("turn settlement resume failed", { session_id: sessionId, error: String(error) });
              await retainedRecovery.abortRetained();
              return false;
            }
          },
          reconcileTerminal: (state) =>
            settleTurnTerminally(terminalSettlementContext, {
              kind: "settlement_redelivery",
              turnId: terminalDeliveryId,
              sessionId,
              taskId: session.task_id,
              state,
            }).then((settlement) => settlement.ackSafe),
          terminalizeExhausted: async (claim) => {
            settlementResumeAttempts = MAX_TURN_SETTLEMENT_RESUME_ATTEMPTS;
            const retainedRecovery = createWarmLeaseSettlementRecovery({
              manager: settlementLeaseManager,
              sessionId,
              taskId,
            });
            try {
              await (deps.retireExhaustedSettlement ?? retireExhaustedTurnSettlement)({
                pool: deps.pool as PgPool,
                sessionId,
                turnId: payload.messageId,
                taskId: session.task_id,
                projectId: taskProjectId,
                snapshotId: loadConfigSafe().sandboxBaseSnapshotId ?? null,
                ...(claim.receipt ? { receipt: claim.receipt } : {}),
                publishEnvelope: (envelope) => deps.bus.publish(envelope),
                acquire: acquireUnlessArchived(retainedRecovery.acquire),
                release: retainedRecovery.release as never,
                signal: ac.signal,
              });
              await retainedRecovery.finishRetained();
            } catch (error) {
              await retainedRecovery.abortRetained();
              throw error;
            }
          },
        });
        if (recoveryOutcome === "project_busy") {
          return { kind: "deferred", mode: "project_lock", delayMs: PROJECT_TREE_LEASE_BUSY_REQUEUE_DELAY_MS };
        }
        if (recoveryOutcome === "requeued") {
          return { kind: "requeued", delayMs: settlementResumeRetryDelayMs(settlementResumeAttempts) };
        }
        if (recoveryOutcome === "settled") {
          await settlementLeaseManager.finishDeferredSettlement?.(
            { sessionId, taskId },
            {
              phase: "settled",
              durableReceiptPersisted: true,
              durableTerminalSettlement: true,
              providerProcessContained: true,
              providerAuthContained: true,
            },
          );
          const recoveryMessages = await deps.store.loadMessages(sessionId).catch((error) => {
            log.warn("task VM recovery lifecycle replay read failed", {
              session_id: sessionId,
              error: String(error),
            });
            return null;
          });
          if (recoveryMessages && taskVmRecovery.hasPendingFailure(recoveryMessages)) {
            const terminalRecovery = await loadTurnSettlement(deps.pool as PgPool, {
              sessionId,
              turnId: payload.messageId,
            }).catch((error) => {
              log.warn("terminal task VM recovery receipt read failed", {
                session_id: sessionId,
                error: String(error),
              });
              return null;
            });
            if (terminalRecovery?.state !== "settlement_pending" && terminalRecovery?.receipt) {
              await taskVmRecovery.flushPersistedFailure(sessionId, terminalRecovery.receipt, recoveryMessages);
            }
          }
          return { kind: "settled" };
        }
      }
    }
    // Past the save recovery, a skipped delivery never reaches the provider.
    if (skippedDeliveryOwesSave && delivery.kind === "skip") {
      log.info(delivery.reason, { session_id: sessionId, task_id: taskId, ...delivery.fields });
      return { kind: "settled" };
    }

    // A durable settlement receipt removes provider authority. Inspect retry
    // evidence only after proving no receipt-bearing recovery owns redelivery.
    if ((job.attempts ?? 0) > 0) {
      const decision = await turnRetryCoordinator.inspectDelivery({
        sessionId: payload.sessionId,
        messageId: payload.messageId,
        failedAttemptIndex: job.attempts ?? 0,
      });
      if (decision && !decision.allowed) {
        log.error("agent delivery retry rejected by durable evidence", {
          job_id: job.id,
          session_id: payload.sessionId,
          failed_attempt_index: job.attempts,
          reason: decision.reason,
        });
        return settleFinalDelivery(settledTurnLeaseDeps, job, {
          kind: "durable_retry_rejected",
          reason: decision.reason,
        }).then(
          (settlement): TurnDisposition => (settlement.ackSafe ? { kind: "settled" } : { kind: "requeued" }),
          (error): TurnDisposition => {
            log.error("failed to settle rejected agent delivery", { job_id: job.id, error: String(error) });
            return { kind: "requeued" };
          },
        );
      }
    }

    const terminalPersonalCodexDeferral =
      job.deferral?.reason === PERSONAL_CODEX_CONTENTION_DEFER_REASON &&
      (session.status === "interrupted" || session.status === "error");
    if (terminalPersonalCodexDeferral) {
      log.info("skipping terminal personal Codex queue entry", {
        session_id: sessionId,
        task_id: taskId,
        status: session.status,
      });
      return { kind: "settled" };
    }

    // Already finalized by the runaway guard (or archived elsewhere) — never
    // re-run an archived session even if it gets re-enqueued. Cheap ack, no
    // model call, no cost. A pending deferred request becomes a durable expiry
    // before the job exits so the UI never keeps showing a request that cannot
    // run.
    if (session.status === "archived") {
      await expireDeferredForArchive(sessionId);
      log.warn("skipping archived agent session", { session_id: sessionId, task_id: taskId });
      return { kind: "settled" };
    }
    // A redelivery of a session the database already settled as `error`. The
    // two evidence-based guards above cannot see this case: `loadTurnSettlement`
    // only finds turns that reached `markTurnSettlementPending` (after provider
    // execution), and `inspectDelivery` only fires when a `TurnFailureStore`
    // marker exists, which provider-retry admission writes. A turn settled by
    // `settleTurnTerminally` BEFORE the provider ran — a pre-provider abort, a
    // route refusal, a cold-seed cap — commits `agent_sessions.status = 'error'`
    // and writes neither marker.
    //
    // So if the ack is then lost (a restart between COMMIT and ack, or an
    // unrelated NACK) and `attempts` is still under the budget, nothing above
    // short-circuits: the worker re-enters provider setup on a session the
    // database considers terminally settled, spending a real model turn and a
    // sandbox create/restore on every redelivery. The status is the fact; the
    // markers are only evidence of one way of reaching it.
    // A terminal write may win before its later transcript/lifecycle write
    // fails. The resulting NACK must use that authoritative session truth on
    // redelivery instead of replaying a provider turn that already finished.
    if (session.status === "error" && (job.attempts ?? 0) > 0) {
      log.warn("skipping redelivery of an already-settled failed session", {
        session_id: sessionId,
        task_id: taskId,
        attempts: job.attempts ?? 0,
      });
      return { kind: "settled" };
    }

    // A failed final-settlement write is itself NACKed. On that redelivery the
    // delivery budget is already exhausted, so retry only the terminal bundle;
    // never re-enter provider setup or spend a fourth model turn.
    if (maxDeliveryAttempts > 0 && (job.attempts ?? 0) >= maxDeliveryAttempts) {
      return {
        kind: "crashed",
        error: new Error("Final delivery settlement is still pending after the delivery budget was exhausted"),
      };
    }

    // Runaway-turn guard: a session whose turns keep failing (FK-orphan before
    // the resilience fix, credit-exhaustion after) was re-run in a tight loop,
    // each iteration a full expensive Opus turn (prod 2026-05-27). Refuse to
    // run another turn once a session has failed too many times in a row —
    // surface a recoverable error and archive it so a fresh user message starts
    // a clean session (getOrCreate skips archived). This caps cost regardless of
    // what re-enqueued the turn. The absolute turn ceiling is the same shape but
    // is off unless configured, since it also stops sessions that are simply
    // long and healthy.
    const failureCapped = maxConsecutiveFailures > 0 && session.failure_count >= maxConsecutiveFailures;
    const turnCapped = maxSessionTurns > 0 && session.turn_count >= maxSessionTurns;
    if (failureCapped || turnCapped) {
      // What the stop row says and carries — including reading the aborted
      // attempts' own causes back off the transcript — belongs to
      // `runaway-guard-evidence.ts`, not to this loop.
      const cap = await decideRunawayCap({
        sessionId,
        failureCapped,
        failureCount: session.failure_count,
        maxSessionTurns,
        loadMessages: (id) => deps.store.loadMessages(id),
        log,
      });
      log.error("runaway-turn guard tripped; archiving session", {
        session_id: sessionId,
        task_id: taskId,
        failure_count: session.failure_count,
        turn_count: session.turn_count,
        reason: cap.reason,
        aborted_attempt_causes: cap.abortedAttemptCauses,
      });
      const archive = () => archiveRunawayWithDeferredExpiry(sessionId);
      const ackSafe = await settleRunawayCap(terminalSettlementContext, {
        session,
        turnId: terminalDeliveryId,
        cap,
        archive,
      });
      return ackSafe ? { kind: "settled" } : { kind: "requeued" };
    }

    let taskSandboxName: string | null = null;
    let taskTeamId: string | null = null;
    let taskCreatedBy: string | null = null;
    let taskWorkspaceModelEnabled = false;
    let taskProjectIsTest = false;
    let taskWorkspaceAuthorityMode: "project" | "task" | null = null;
    if (deps.pool) {
      const taskRow = await deps.pool.query<{
        sandbox_name: string | null;
        team_id: string | null;
        created_by: string | null;
        project_id: string | null;
        workspace_model_enabled: unknown;
        is_test: unknown;
        workspace_rollout_origin: ProjectWorkspaceRolloutOrigin | null;
        workspace_rollout_state: ProjectWorkspaceRolloutState | null;
      }>(
        `SELECT sandbox_name, team_id, created_by, project_id,
                (SELECT p.workspace_model_enabled FROM projects p WHERE p.id = tasks.project_id)
                  AS workspace_model_enabled,
                (SELECT p.is_test FROM projects p WHERE p.id = tasks.project_id) AS is_test,
                (SELECT r.origin FROM project_workspace_rollout_state r WHERE r.project_id = tasks.project_id)
                  AS workspace_rollout_origin,
                (SELECT r.state FROM project_workspace_rollout_state r WHERE r.project_id = tasks.project_id)
                  AS workspace_rollout_state
           FROM tasks
          WHERE id = $1`,
        [taskId],
      );
      if (taskRow.rows[0]) {
        taskSandboxName = taskRow.rows[0].sandbox_name;
        taskTeamId = taskRow.rows[0].team_id;
        taskCreatedBy = taskRow.rows[0].created_by;
        taskProjectId = taskRow.rows[0].project_id;
        taskWorkspaceModelEnabled = parseWorkspaceModelEnabled(taskRow.rows[0].workspace_model_enabled);
        taskProjectIsTest = taskRow.rows[0].is_test === true;
        taskWorkspaceRolloutState = taskRow.rows[0].workspace_rollout_state ?? null;
        const hasRolloutAuthorityFields =
          Object.hasOwn(taskRow.rows[0], "workspace_rollout_origin") &&
          Object.hasOwn(taskRow.rows[0], "workspace_rollout_state");
        if (taskProjectId && hasRolloutAuthorityFields) {
          taskWorkspaceAuthorityMode = resolveProjectWorkspaceRolloutAuthorityMode({
            origin: taskRow.rows[0].workspace_rollout_origin,
            state: taskRow.rows[0].workspace_rollout_state,
            workspaceModelEnabled: taskRow.rows[0].workspace_model_enabled,
          });
          if (resolveClaimedWorkspaceMode(taskId, taskProjectId, session.cwd_path) !== taskWorkspaceAuthorityMode) {
            throw new ProjectWorkspaceRolloutAdmissionError(
              taskRow.rows[0].workspace_rollout_state,
              "The queued agent session has inconsistent workspace authority; retry after an operator repairs it",
            );
          }
        }
      }
    }
    // Who sent this turn; resolveTurnProviderRouting may name a different payer.
    const turnSenderUserId = resolveTurnActorUserId(payload.actorUserId, taskCreatedBy);
    // The team the sender pays with: the one the API admitted this turn against, as its message
    // recorded it (a follow-up queued behind a running turn carries it until it is written below),
    // so a sender who has left that team since still bills it.
    const turnPayerTeamId =
      resolveQueuedPayerTeamId(payload.payerTeamId) ??
      (deps.pool && turnSenderUserId
        ? await resolveTurnPayerTeamId(deps.pool, { taskId, teamId: taskTeamId }, turnSenderUserId, payload.messageId)
        : taskTeamId);
    // Children (run_agent) answer to the team that admitted and pays for the turn, as the root does.
    const turnAuthor = { teamId: turnPayerTeamId, actorUserId: turnSenderUserId };
    // Run once a Studio cut is durably settled (studio-cut-continuation.ts).
    const continueAfterStudioCut = (budgetStopped: boolean) =>
      enqueueStudioCutContinuation(
        { store: deps.store, checkQuota: deps.checkQuota, enqueue: (job) => enqueueAgentTurn(deps.queue, job), log },
        {
          payload,
          interruptReason: interruptReasonForAbort(ac.signal),
          userStopped: isUserStopAbort(ac.signal),
          budgetStopped,
          pickupStopGeneration,
          quotaActorUserId: session.purpose === "human_briefing" ? null : turnSenderUserId,
          teamId: turnPayerTeamId,
        },
      );

    // The join keys stamped on every runtime lifecycle fact this turn emits
    // (agent/sandbox-lifecycle-log.ts). Mutable because the turn learns them in
    // stages — the effective model, then the runtime at acquisition, then the
    // route id when a stored decision is revalidated — and because the terminal
    // cleanup fact in `finally` must carry whatever was known before a failure.
    // Nothing here changes control flow.
    const turnLifecycle: SandboxLifecycleTurn = {
      sessionId,
      taskId,
      turnId: payload.messageId,
      routeId: null,
      provider: session.provider,
      model: null,
      runtime: null,
      runtimeBackend: null,
    };
    // Stable labels for the cleanup steps whose failure the `finally` below
    // deliberately swallows so one bad teardown cannot mask the turn's real
    // error. Swallowing the error is right; asserting "cleanup settled"
    // afterwards is not, so every swallow site records itself here and the
    // terminal fact is earned rather than assumed.
    const cleanupFailures: string[] = [];
    const recordCleanupFailure = (step: string): void => {
      if (!cleanupFailures.includes(step)) cleanupFailures.push(step);
    };
    // True only while this turn is between "start acquiring a runtime" and
    // "runtime acquired", so the outer catch can tell a runtime-acquisition
    // failure apart from every other way a turn dies.
    let acquiringRuntime = false;
    let acq: AcquiredChat | null = null;
    let warmLeaseCheckout: WarmLeaseCheckout | null = null;
    // The project's shared VM lease for a project-mode Vercel chat, else the per-chat warm lease.
    let turnLeaseManager: SandboxWarmLeaseManager = sandboxLeaseManager;
    let turnVm: VercelTurnVm | null = null;
    /** A "Starting the project computer…" row is open until this turn's Drive is ready. */
    let preparingProjectComputer = false;
    /**
     * Close this turn's acquisition window exactly once, naming what really
     * happened. The rule itself lives in `runtimeAcquisitionOutcome`, so this
     * stays one branch over an already-decided reason.
     */
    const settleRuntimeAcquisition = (failure?: { error: unknown; turnCancelled: boolean }): void => {
      if (!acquiringRuntime) return;
      acquiringRuntime = false;
      const classified: RuntimeAcquisitionFailure | null = failure
        ? {
            turnCancelled: failure.turnCancelled,
            ownershipSettled: sandboxAcquisitionOwnershipSettled(failure.error),
          }
        : null;
      const reason = runtimeAcquisitionOutcome({ sandboxAcquired: acq !== null, failure: classified });
      if (reason === "runtime_acquired") {
        turnLifecycle.runtime = acq ? "isolated_sandbox" : "host";
        recordSandboxLifecycle(reason, turnLifecycle, { sandbox_name: acq?.sandboxName ?? null });
        return;
      }
      recordSandboxLifecycle(reason, turnLifecycle, {
        // Both classifier inputs travel with the verdict, so a cancellation
        // that may still have leaked a microVM stays visible on the line.
        turn_cancelled: classified?.turnCancelled ?? false,
        ownership_settled: classified?.ownershipSettled ?? true,
        error: failure ? formatErrorChain(failure.error) : null,
      });
    };
    // Keeps the microVM's session timeout ahead of a long turn's wall-clock so
    // Vercel never kills it mid-stream. Stopped in `finally` before release.
    let sandboxTimeoutHeartbeat: SandboxTimeoutHeartbeat | null = null;
    let hasOwnedWarmLease = false;
    let sandboxTimeoutHeartbeatStopped = false;
    const stopSandboxTimeoutHeartbeat = (): void => {
      if (sandboxTimeoutHeartbeatStopped) return;
      sandboxTimeoutHeartbeatStopped = true;
      sandboxTimeoutHeartbeat?.stop();
    };
    // DO runtime: ids of this turn's runner token and per-audience `rt_` broker
    // tokens, revoked in `finally` so a finished turn leaves nothing usable.
    const runtimeProxyTokenIds: string[] = [];
    // Tracks whether this turn's outcome has been fed to the runaway-turn guard
    // so the catch path can count a pre-run throw (e.g. sandbox acquire failure)
    // exactly once — otherwise a persistent failure nack-loops forever past the
    // guard, and an in-turn failure that already counted would double-count.
    let turnOutcomeRecorded = false;
    let turnBudgetState: SessionBudgetState | null = null;
    let budgetPauseRequested = false;
    let budgetPauseFinalized = false;
    // When today's trial allowance refills, while that allowance is what bounds
    // this turn: reaching it ends the turn with a notice, not a check-in.
    let trialCeilingRefillsAt: Date | null = null;
    let trialCeilingEndsAt: Date | null = null;
    let providerAuthSelection: ProviderAuthSelectionRow | null = null;
    let managedCodexRoute: ManagedCodexRouteSnapshot | null = null;
    let providerAuthTerminalFailurePersisted = false;
    let activeProviderAuthTurn: ActiveProviderAuthTurn | null = null;
    let personalProviderAuthMaterialized = false;
    const providerProcessScope = createTurnProviderProcessScope();
    // The turn's chat policy, once built: the turn end shares the chat's own project files under it.
    let chatTurnFilesystemPolicy: AgentFilesystemPolicy | undefined;
    // What Files never mirrors (a project VM's ignore rules): the turn end does not share it.
    let chatTurnIgnore: WorkspaceIgnoreRules = NO_WORKSPACE_IGNORE_RULES;
    const endChatTurnProcesses = () =>
      providerProcessScope.endChatProcesses(
        acq?.sandbox,
        sessionId,
        chatTurnFilesystemPolicy,
        chatTurnIgnore,
        (error) => {
          recordCleanupFailure("chat_turn_processes");
          log.warn("chat turn-end process kill failed", { task_id: taskId, error: String(error) });
          // Its leftovers may still write the tree: never pull it, and quarantine the lease.
          workspacePullProhibited = true;
          if (warmLeaseCheckout) workspaceBridgeLeaseQuarantineRequired = true;
        },
      );
    let warmLeaseLifecyclePhase: "running" | "settling" | "reconnecting" | "settled" = "running";
    let warmLeaseDurableReceiptPersisted = false;
    let warmLeaseDurableTerminalSettlement = false;
    const taskVmRecoveryLifecycle = taskVmRecovery.createLifecycle(sessionId);
    let activeScriptedTurn: MaterializedScriptedTurn | null = null;
    let activeCursorFakeBroker: MaterializedCursorFakeBroker | null = null;
    let scriptedTurnReleaseFailed = false;
    let providerAuthFinalized = false;
    let providerRetryAdmission: ProviderRetryAdmissionService<TurnProviderReplyCommit> | null = null;
    let providerAuthCredentialReleaseFailed = false;
    let providerAuthContainmentIndeterminate = false;
    let releaseProviderAuthContainment: ProviderAuthContainmentRelease | null = null;
    let providerAuthRuntimeRetirement: "none" | "pending" | "retired" = "none";
    let providerContinuityReset = false;
    let providerAuthRuntimeServerId: string | null = null;
    let providerAuthRuntimeKind: RuntimeBackendKind = "host";
    let workspaceBridgeLeaseQuarantineRequired = false;
    let workspacePullProhibited = false;
    let personalTranscriptsScrubbed = false;
    // A personal turn's transcripts stay with the chat; none may keep its login
    // past this turn. Once per turn, before the pull and before the login is
    // released, on the normal and the throwing exit alike.
    const scrubPersonalTranscripts = async (): Promise<void> => {
      // Assigned inside the provider callback, so TypeScript's narrowing would read it as never-set.
      const personalTurn = activeProviderAuthTurn as ActiveProviderAuthTurn | null;
      if (personalTranscriptsScrubbed || personalTurn?.source !== "user_subscription") return;
      personalTranscriptsScrubbed = true;
      await personalTurn.credentialLease.scrubProviderTranscripts().catch((error: unknown) => {
        log.error("personal provider transcript scrub failed", {
          session_id: sessionId,
          error: formatErrorChain(error),
        });
        workspacePullProhibited = true;
        if (warmLeaseCheckout) workspaceBridgeLeaseQuarantineRequired = true;
      });
    };
    let providerExecutionStarted = false;
    // Instant Read running beside this turn; settled at prompt time, abandoned on any earlier exit.
    let instantReadTurn: InstantReadTurn | null = null;
    let runtimeTurnLockLease: RuntimeTurnLockLease | null = null;
    // Separate PROJECT-scoped fail-fast fence shared by every execution core
    // that can write the canonical project tree (see acquire site below).
    let projectTreeTurnLease: RuntimeTurnLockLease | null = null;
    // Vercel save window. Every exit releases it before any sandbox teardown
    // (network calls), so a sibling chat's save never waits through them.
    let projectTreeSaveLease: RuntimeTurnLockLease | null = null;
    // Aborted when the save lock's session dies: the Files sync stops before its
    // next write, since a sibling chat may already hold the lock and be saving.
    const projectTreeSaveFence = new AbortController();
    const releaseProjectTreeSaveWindow = async (): Promise<void> => {
      const lease = projectTreeSaveLease;
      projectTreeSaveLease = null;
      await lease?.release();
    };
    const destroyFailedPreTurnWarmLease = async (failure: unknown): Promise<void> => {
      const checkout = warmLeaseCheckout;
      if (!checkout) return;
      workspaceBridgeLeaseQuarantineRequired = true;
      workspacePullProhibited = true;
      const failedProjectVmId = turnVm?.projectVmProjectId ?? null;
      if (failedProjectVmId) {
        // A shared project VM serves teammates' turns: only this chat leaves it.
        try {
          await projectVmLeases.detachFailedPreTurn(failedProjectVmId, checkout);
        } catch (retirementError) {
          throw new AggregateError(
            [failure, retirementError],
            "Post-acquire pre-turn failure could not contain this chat on its project VM",
          );
        } finally {
          stopSandboxTimeoutHeartbeat();
        }
        warmLeaseCheckout = null;
        acq = null;
        hasOwnedWarmLease = false;
        workspaceBridgeLeaseQuarantineRequired = false;
        return;
      }
      const sandbox = checkout.acq.sandbox;
      let result: Awaited<ReturnType<SandboxWarmLeaseManager["quarantine"]>>;
      try {
        result = await turnLeaseManager.quarantine(checkout, {
          markQuarantined: async () => {
            if (sandbox.workspaceRestoreRequired === true) return;
            if (!sandbox.markWorkspaceRestoreIncomplete) {
              throw new Error("Pre-turn sandbox quarantine has no durable restore-state writer");
            }
            await sandbox.markWorkspaceRestoreIncomplete();
          },
          destroyImmediately: true,
          exactSessionStopOnly: true,
        });
      } catch (retirementError) {
        throw new AggregateError(
          [failure, retirementError],
          "Post-acquire pre-turn failure could not retire the exact sandbox session",
        );
      } finally {
        stopSandboxTimeoutHeartbeat();
      }
      if (result?.destroyed !== true) {
        throw new Error("Post-acquire pre-turn failure did not destroy the exact sandbox session", {
          cause: failure,
        });
      }
      warmLeaseCheckout = null;
      acq = null;
      hasOwnedWarmLease = false;
      workspaceBridgeLeaseQuarantineRequired = false;
    };
    const applyProviderAuthFinalizationPatch = (patch: ProviderAuthFinalizationStatePatch): void => {
      if (patch.finalized) providerAuthFinalized = true;
      if (patch.statusWriteFailed) {
        log.error("provider auth outcome persistence failed", { task_id: taskId });
      }
      if (patch.credentialReleaseFailed) {
        recordCleanupFailure("provider_auth_credential_release");
        providerAuthCredentialReleaseFailed = true;
        // A sub-agent's patch carries no callback; it must not drop the one the root turn retained.
        if (patch.releaseContainment) releaseProviderAuthContainment = patch.releaseContainment;
        providerAuthContainmentIndeterminate = releaseProviderAuthContainment === null;
        if (warmLeaseCheckout) {
          workspaceBridgeLeaseQuarantineRequired = true;
          workspacePullProhibited = true;
        }
        log.error("provider auth credential release failed", { task_id: taskId });
      }
    };
    const releaseRuntimeFenceAfterRuntimeDestroyed = async (): Promise<void> => {
      await runtimeTurnLockLease?.release();
      runtimeTurnLockLease = null;
    };
    const releaseProviderAuthAfterRuntimeDestroyed = createProviderAuthDestroyedRelease({
      releaseContainment: async () => {
        const releaseContainment = releaseProviderAuthContainment;
        if (!releaseContainment) throw new Error("Provider auth containment callback is unavailable");
        await releaseContainment({ runtimeDestroyed: true });
        releaseProviderAuthContainment = null;
      },
      releaseRuntimeFence: releaseRuntimeFenceAfterRuntimeDestroyed,
    });
    let unregisterProviderAccountInterrupt: (() => void) | undefined;
    let resolveProviderAccountSettled!: () => void;
    const providerAccountSettled = new Promise<void>((resolve) => {
      resolveProviderAccountSettled = resolve;
    });
    const cursorTurnLifecycle = createCursorJwtAgentIntegration({
      provider: session.provider,
      sessionId,
      turnId: payload.messageId,
      store: deps.cursorIssuerLifecycleStore,
      evict: deps.evictCursorJwtIssuer,
      scheduler: deps.cursorIssuerHeartbeatScheduler,
      onLeaseFailure: (error) => {
        workspaceBridgeLeaseQuarantineRequired = true;
        workspacePullProhibited = true;
        ac.abort(error);
      },
    });
    const markScriptedTurnCleanupFailure = (): void => {
      // A private scripted root has the same no-reuse rule as credential
      // state in a remote Vercel runtime. Host roots are unique per turn and do
      // not justify any persistent cleanup state after the turn fails.
      const remoteRuntimeReleaseFailed = acq !== null;
      workspaceBridgeLeaseQuarantineRequired ||= remoteRuntimeReleaseFailed;
      scriptedTurnReleaseFailed = true;
    };
    const cleanupScriptedTurn = async (): Promise<void> => {
      const scriptedTurn = activeScriptedTurn;
      const cursorFakeBroker = activeCursorFakeBroker;
      if (!scriptedTurn && !cursorFakeBroker) return;
      try {
        if (scriptedTurn) {
          await scriptedTurn.cleanup();
          if (activeScriptedTurn === scriptedTurn) activeScriptedTurn = null;
        }
        if (cursorFakeBroker) {
          await cursorFakeBroker.cleanup();
          if (activeCursorFakeBroker === cursorFakeBroker) activeCursorFakeBroker = null;
        }
      } catch {
        markScriptedTurnCleanupFailure();
        throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.MaterializeFailed);
      }
    };
    const retireScriptedTurnAfterSandboxVanishProof = async (): Promise<void> => {
      const scriptedTurn = activeScriptedTurn;
      if (!scriptedTurn) return;
      try {
        await scriptedTurn.retireAfterSandboxVanishProof();
        if (activeScriptedTurn === scriptedTurn) activeScriptedTurn = null;
      } catch {
        markScriptedTurnCleanupFailure();
        throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.MaterializeFailed);
      }
    };
    try {
      activeAbortControllers.add(ac);
      await cursorTurnLifecycle?.prepare();
      // A follow-up accepted while the prior turn was running is persisted only
      // at pickup. Make its transcript entry durable — before a newly exhausted
      // budget pauses this job, otherwise the accepted user message would
      // disappear — and advance the claim's turn identity to it, both before
      // `running`: a running session can only be settled by the turn it names,
      // so a follow-up that fails to persist must leave the session as the prior
      // turn settled it instead of running under an identity nobody owns.
      const queuedPrompt = await persistQueuedUserMessage(payload, session, deps.store, deps.bus, turnPayerTeamId);
      if (queuedPrompt && deps.pool) {
        const priorClaim = session.provider_options[AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION];
        const claimRefreshed = await refreshQueuedTurnClaim({
          pool: deps.pool,
          sessionId,
          turnId: payload.messageId,
          priorClaim: typeof priorClaim === "string" ? priorClaim : null,
        });
        if (!claimRefreshed) return { kind: "requeued" };
        session.provider_options[AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION] = payload.messageId;
      }
      // `running` is externally actionable: publish it only after the interrupt
      // registry can synchronously cancel every remaining pre-provider await.
      // Fenced on the session as it was picked up: a Stop that reached this turn since then
      // must not be revived into `running`, or the turn would run on after the person stopped it.
      const pickedUpClaimNonce = claimNonceFromOptions(session.provider_options);
      // Durable turn ownership before `running`: the previous turn of this
      // session has ended (turns are serialized), so any broker token it issued
      // and failed to revoke at its end dies here, before a broker could accept
      // it during this turn's startup.
      if (deps.runtimeTokenStore) {
        const swept = await deps.runtimeTokenStore.revokeSessionTurnTokens({
          sessionId,
          exceptTurnId: payload.messageId,
        });
        if (swept > 0) {
          log.warn("runtime proxy tokens of an earlier turn revoked at turn start", {
            session_id: sessionId,
            turn_id: payload.messageId,
            revoked: swept,
          });
        }
      }
      const started = await transitionTurnNonterminally(terminalSettlementContext, {
        sessionId,
        taskId,
        status: "running",
        startFence: { claimNonce: pickedUpClaimNonce, stopGeneration: pickupStopGeneration },
      });
      if (!started.flipped) {
        // The start lost, so either this claim was settled and re-claimed, or a Stop is under
        // way whose abort has not reached this worker yet. Only the second is this worker's
        // to close, and the settle decides that by compare-and-set on the claim it picked up
        // — reading the session first and writing after would end a turn that is no longer
        // this worker's, and append its lifecycle row to the new turn's transcript.
        const settlement = await settleTurnTerminally(terminalSettlementContext, {
          kind: "pre_provider_abort",
          turnId: terminalDeliveryId,
          sessionId,
          taskId,
          interruptReason: interruptReasonForAbort(ac.signal),
          claimFence: { statuses: [...UNSETTLED_TURN_SESSION_STATUSES], claimNonce: pickedUpClaimNonce },
        });
        if (!settlement.ackSafe) throw new Error("Lost-start terminal bundle is not durable");
        log.info("skipping a turn stopped or superseded before it started", { session_id: sessionId, task_id: taskId });
        return { kind: "settled" };
      }
      if (queuedPrompt && deps.pool && payload.queuedUserSkillBindings?.length) {
        await bindQueuedPromptSkillSnapshots(deps.pool, payload);
      }
      const durableBudgetState = (await deps.sessionBudgetGuard?.getState(sessionId)) ?? null;
      // Media and legacy usageStore inserts remain fire-and-forget. Use the
      // larger in-process total as their same-process write-lag backstop; root
      // token attempts are awaited before queue settlement.
      turnBudgetState = durableBudgetState
        ? deriveSessionBudgetState({
            spentUsd: Math.max(
              durableBudgetState.spentUsd,
              deps.costAggregator?.getSessionCostUsd(sessionId) ?? durableBudgetState.spentUsd,
            ),
            budgetUsd: durableBudgetState.budgetUsd,
          })
        : null;
      if (turnBudgetState?.paused) {
        const settlement = await settleTurnTerminally(terminalSettlementContext, {
          kind: "budget_pause",
          turnId: terminalDeliveryId,
          sessionId,
          taskId,
          markBudgetPauseFinalized: () => {
            budgetPauseFinalized = true;
          },
          requestBudgetDecision: () => requestBudgetDecision(sessionId, taskId),
        });
        if (!settlement.ackSafe) throw new Error("Budget-pause terminal bundle is not durable");
        return { kind: "settled" };
      }
      // Conditional branch (not ??): a queued follow-up without a selection
      // must not fall through to the DB resolver — its message was persisted
      // just above. Observe eager reads immediately so early rejections cannot
      // become unhandled while ordered awaits preserve failure precedence and
      // keep workspace seeding at its existing boundary.
      const serverPrompt = payload.serverPrompt?.trim() || null;
      const promptVideoContextPromise = queuedPrompt
        ? Promise.resolve(queuedPrompt.videoContext)
        : serverPrompt
          ? Promise.resolve(null)
          : (deps.resolvePromptVideoContext?.(payload) ?? Promise.resolve(null));
      void promptVideoContextPromise.catch(() => undefined);
      const promptArtifactContextPromise = queuedPrompt
        ? Promise.resolve(queuedPrompt.artifactContext)
        : serverPrompt
          ? Promise.resolve(null)
          : (deps.resolvePromptArtifactContext?.(payload) ?? Promise.resolve(null));
      void promptArtifactContextPromise.catch(() => undefined);
      // loadConfigSafe (not loadConfig): reading the sandbox flag must not throw
      // when unrelated required env vars are absent. Isolation is a global product
      // invariant, not a per-task opt-in: the kill-switch stays the global flag
      // (USE_VERCEL_SANDBOX=false + recreate worker); `tasks.use_sandbox` is unread.
      const cfg = loadConfigSafe();
      const useVercelSandbox = deps.useVercelSandbox ?? cfg.useVercelSandbox === true;
      const runtimeAdmission = await provisionProjectRuntime({
        pool: deps.pool,
        projectId: taskProjectId,
        config: cfg,
        useVercelSandbox,
        runtimeServerStore: deps.runtimeServerStore,
        runtimeTokenStore: deps.runtimeTokenStore,
        runtimeRunnerTransport: deps.runtimeRunnerTransport,
      });
      const { activeRuntime, runnerUnavailable, runtimeBackendKind } = runtimeAdmission;
      const { unresolvedPrompt, promptAttachments, userProfileContext } = await resolveTurnPromptInputs({
        payload,
        queuedPrompt,
        serverPrompt,
        resolvePrompt: deps.resolvePrompt,
        resolvePromptAttachments: deps.resolvePromptAttachments,
        resolvePromptUserProfile: deps.resolvePromptUserProfile,
      });
      const resolvedPrompt = requireResolvedAgentPrompt({
        prompt: unresolvedPrompt,
        attachmentCount: promptAttachments.length,
        sessionId,
        taskId,
        messageId: payload.messageId,
      });
      if (taskWorkspaceModelEnabled) {
        await mkdir(session.cwd_path, { recursive: true });
      }
      const chatContextRoot = deps.pool
        ? await (deps.resolveChatContext ?? resolveChatContextForTaskWorkspace)(deps.pool, taskId, session.cwd_path)
        : null;
      const claimedWorkspaceModelEnabled = deps.resolveChatContext
        ? chatContextRoot !== null
        : deps.pool
          ? resolveClaimedWorkspaceMode(taskId, taskProjectId, session.cwd_path) === "project"
          : taskWorkspaceModelEnabled;
      const brokeredProvisioningRequired = projectRuntimeRequiresBrokeredProvisioning(
        runtimeAdmission,
        claimedWorkspaceModelEnabled,
      );
      let instantReadAssistantMessage: string | null = null;
      // Set when the note was still being written as the prompt was composed.
      let instantReadPending = false;
      let instantReadReservedSeq: number | null = null;
      const requestedRootModel =
        payload.model ?? session.requested_model ?? DEFAULT_MODEL_BY_PROVIDER[session.provider];
      const effectiveRootModel =
        requestedRootModel === "auto" ? DEFAULT_MODEL_BY_PROVIDER[session.provider] : requestedRootModel;
      turnLifecycle.model = effectiveRootModel;
      const effectiveAutoCompactThreshold = autoCompactThresholdTokens(effectiveRootModel, autoCompactWindowFraction);
      // A person sent this turn: not a scheduled run and not an internal continuation.
      const personalAuthEligible = !payload.scheduledRunExecutionId && serverPrompt === null;
      const routing = await resolveTurnProviderRouting(
        deps,
        {
          sessionId,
          taskId,
          messageId: payload.messageId,
          provider: session.provider,
          model: effectiveRootModel,
          personalAuthEligible,
          // A Talent brief is Studio-funded and capped at admission (agent-turn-submit-inputs.ts).
          enforceQuota: session.purpose !== "human_briefing",
          authSourceOverride: payload.authSourceOverride,
          runtimeBackendKind,
          runnerUnavailable: runnerUnavailable !== null,
        },
        turnSenderUserId,
        turnPayerTeamId,
      );
      managedCodexRoute = routing.snapshot;
      providerAuthSelection = routing.selection;
      providerContinuityReset = routing.resetProviderContinuity;
      const { readQuotaVerdict, actorUserId: turnActorUserId } = routing;
      let workspacePromptContext: WorkspacePromptContext | null = null;
      let preTurnErr =
        routing.providerAuthRefusal ??
        (await resolveProjectRuntimeAdmissionRefusal({
          admission: runtimeAdmission,
          runtimeServerStore: deps.runtimeServerStore,
          projectId: taskProjectId,
          providerAuthSource: providerAuthSelection?.auth_source ?? null,
          brokeredProvisioningRequired,
        }));
      if (
        !preTurnErr &&
        payload.instantReadCandidate === true &&
        !runnerUnavailable &&
        !brokeredProvisioningRequired &&
        session.provider !== "cursor"
      ) {
        // Beside the turn, never in front of it: locks, the workspace push and
        // the runtime start now, and the prompt waits for the note only if it
        // is already being written (`queue/instant-read-turn.ts`).
        const instantReadRunner = deps.instantRead;
        const instantReadInput = {
          taskId,
          sessionId,
          turnId: payload.messageId,
          actorUserId: turnSenderUserId,
          provider: session.provider,
          attemptIndex: tokenUsageAttemptIndex(job.attempts),
          brief: resolvedPrompt,
          attachmentKinds: promptAttachments.map((attachment) => attachment.type),
          runtimeLocation: resolveInstantReadRuntimeLocation(runtimeBackendKind, activeRuntime?.server.region),
          firstTurnCandidate: true,
        };
        instantReadTurn = instantReadRunner
          ? startInstantReadTurn(
              (persistSlot) => runInstantReadFailOpen(instantReadRunner, { ...instantReadInput, persistSlot }),
              (error) =>
                log.error("instant read usage not recorded after the turn moved on", {
                  task_id: taskId,
                  session_id: sessionId,
                  turn_id: payload.messageId,
                  error: formatErrorChain(error),
                }),
            )
          : null;
        if (instantReadTurn) instantReadTurnsBySession.set(sessionId, instantReadTurn);
      }
      const { videoStudioEnabled, videoContext: promptVideoContext } = preTurnErr
        ? { videoStudioEnabled: false, videoContext: null }
        : await resolveTurnVideoStudio({
            resolve: deps.resolveVideoStudioEnabled,
            pool: deps.pool,
            queuedOrStoredVideoContext: await promptVideoContextPromise,
          });
      const promptArtifactContext = preTurnErr ? null : await promptArtifactContextPromise;
      const prompt = resolvedPrompt;
      // Studio-prepended turn context (sibling chats, pending Drive copies), recorded where composed below.
      let turnContextPreamble = "";
      const buildFreshProviderPrompt = async (composedPrompt = prompt): Promise<string> => {
        // Keep that context ahead of the conversation history so it never reads
        // as words the user wrote. Any other composition (sandbox recovery,
        // human briefs) is passed through unchanged.
        const { preamble, currentPrompt } = splitTurnContextPreamble(composedPrompt, turnContextPreamble, prompt);
        const withPreamble = (history: string): string => (preamble ? `${preamble}\n\n${history}` : history);
        if (instantReadAssistantMessage) {
          return withPreamble(
            buildInstantReadConversationContinuationPrompt({
              userMessage: currentPrompt,
              assistantMessage: instantReadAssistantMessage,
            }),
          );
        }
        if (instantReadPending) return withPreamble(buildInstantReadPendingPrompt({ userMessage: currentPrompt }));
        if (deps.loadTaskConversationContext) {
          return withPreamble(
            await deps.loadTaskConversationContext({
              taskId,
              currentMessageId: payload.messageId,
              currentPrompt,
            }),
          );
        }
        if (deps.pool) {
          return withPreamble(
            await loadTaskConversationContextPrompt(deps.pool, {
              taskId,
              currentMessageId: payload.messageId,
              currentPrompt,
            }),
          );
        }
        return withPreamble(buildResumeSeedPrompt(await deps.store.loadMessages(sessionId), currentPrompt));
      };
      const settleInterruptedBeforeProvider = async (): Promise<boolean> => {
        if (!ac.signal.aborted) return false;
        if (!isIntentionalAgentTurnInterruption(ac.signal, false)) {
          const error = agentTurnAbortError(ac.signal);
          const settlement = await settleTurnTerminally(terminalSettlementContext, {
            kind: "pre_provider_abort",
            turnId: terminalDeliveryId,
            sessionId,
            taskId,
            error: { message: error.message, causeCode: classifyAgentTurnFailureError(error) },
          });
          if (!settlement.ackSafe) throw new Error("Pre-provider abort terminal bundle is not durable");
          return true;
        }
        const settlement = await settleTurnTerminally(terminalSettlementContext, {
          kind: "pre_provider_abort",
          turnId: terminalDeliveryId,
          sessionId,
          taskId,
          interruptReason: interruptReasonForAbort(ac.signal),
        });
        if (!settlement.ackSafe) throw new Error("Pre-provider interruption terminal bundle is not durable");
        // Not budget-stopped: a budget pause can only happen once the provider runs.
        await continueAfterStudioCut(false);
        return true;
      };
      // Deferred compaction gets one attempt before automatic compaction and
      // before provider acquisition. Observing a token suppresses auto for this
      // turn even when cancellation wins or the recap resolves terminally.
      let effectiveProviderSessionId = providerContinuityReset ? null : session.provider_session_id;
      const scriptedTurnConfig = resolveScriptedTurnConfig(process.env, taskProjectIsTest);
      // Thin is a per-turn provider execution core, not durable task state. Test
      // query overrides and authorized scripted turns stay on the classic loop,
      // as do host/DO and unsupported providers. Thin has no host transport or
      // scripted CLI substitution boundary. Routed before compaction: a thin CLI
      // compacts its own native session, so Studio never auto-compacts it (a
      // user-requested /compact still runs below).
      const thinRouting = resolveThinTurnRouting({
        hasQueryOverride: Boolean(deps.queryFn),
        isScriptedTurnAuthorized: scriptedTurnConfig !== null,
        provider: session.provider,
        runtimeBackendKind,
        providerSessionId: effectiveProviderSessionId,
        providerSessionCore: providerSessionCoreFromOptions(session.provider_options),
      });
      const effectiveCore = thinRouting.effectiveCore;
      // The briefing profile must cross the classic adapters that enforce its
      // native no-tool mode. Thin CLIs intentionally fail closed for it.
      const usesThinCore = session.purpose === "human_briefing" ? false : effectiveCore === "thin";
      const capabilitySeedSuppressed = suppressesCapabilitySeed({
        usesThinCore,
        provider: session.provider,
        hasChatContext: chatContextRoot !== null,
      });
      const compactionPool = deps.pool;
      const deferredRequest =
        !preTurnErr && compactionPool ? await getDeferredCompactionRequest(compactionPool, sessionId) : null;
      if (deferredRequest) {
        const compaction = await consumeDeferredCompactionRequest(
          {
            loadMessages: (id) => deps.store.loadMessages(id),
            finalizeBoundary: (draft) => {
              if (draft.trigger !== "deferred") {
                throw new Error("Deferred compaction attempted a non-deferred finalizer");
              }
              return finalizeCompactionBoundary(compactionPool as PgPool, draft);
            },
            finalizeTerminal: (terminal) => finalizeDeferredCompactionTerminal(compactionPool as PgPool, terminal),
            summarize: deps.compactSummarize,
            summarizeOptions: compactSummaryModel ? { model: compactSummaryModel } : {},
            boundaryMetrics: {
              ...(effectiveAutoCompactThreshold > 0 ? { thresholdTokens: effectiveAutoCompactThreshold } : {}),
              contextWindowTokens: contextWindowTokensForModel(effectiveRootModel),
              model: effectiveRootModel,
            },
            abortSignal: ac.signal,
            publishEvent: (event) => deps.bus.publish(event),
            recordOutcome: ({ durationMs, ...report }) =>
              (deps.compactionLogger ?? log).info(CONTEXT_COMPACTION_OUTCOME_LOG, {
                session_id: sessionId,
                trigger: "deferred",
                ...report,
                duration_ms: durationMs,
              }),
          },
          sessionId,
          deferredRequest.requestId,
        );
        if (compaction.providerSessionReset) {
          effectiveProviderSessionId = null;
          log.info("deferred-compacted session", { session_id: sessionId });
        }
        if (compaction.stopTurn) {
          if (ac.signal.aborted) await settleInterruptedBeforeProvider();
          return { kind: "settled" };
        }
      } else if (
        !preTurnErr &&
        !usesThinCore &&
        effectiveAutoCompactThreshold > 0 &&
        effectiveProviderSessionId !== null &&
        compactionPool
      ) {
        // An unreadable size skips this turn's check rather than guessing one.
        const contextSize = await estimateSessionContextTokens(compactionPool, sessionId).catch(() => null);
        if (contextSize && shouldAutoCompact(contextSize.tokens, effectiveAutoCompactThreshold)) {
          const compaction = await compactAgentSessionAutomatically(
            {
              loadMessages: (id) => deps.store.loadMessages(id),
              finalizeBoundary: (draft) => finalizeCompactionBoundary(compactionPool, { ...draft, trigger: "auto" }),
              summarize: deps.compactSummarize,
              summarizeOptions: compactSummaryModel ? { model: compactSummaryModel } : {},
              boundaryMetrics: {
                triggerTokens: contextSize.tokens,
                triggerSource: contextSize.source,
                thresholdTokens: effectiveAutoCompactThreshold,
                contextWindowTokens: contextWindowTokensForModel(effectiveRootModel),
                model: effectiveRootModel,
              },
              abortSignal: ac.signal,
              publishBoundary: (boundary) => deps.bus.publish(boundary),
              recordOutcome: ({ durationMs, ...report }) =>
                (deps.compactionLogger ?? log).info(CONTEXT_COMPACTION_OUTCOME_LOG, {
                  session_id: sessionId,
                  model: effectiveRootModel,
                  context_window_tokens: contextWindowTokensForModel(effectiveRootModel),
                  context_window_fallback: !Object.hasOwn(CONTEXT_WINDOW_TOKENS_BY_MODEL, effectiveRootModel),
                  window_fraction: autoCompactWindowFraction,
                  effective_threshold_tokens: effectiveAutoCompactThreshold,
                  context_tokens: contextSize.tokens,
                  context_source: contextSize.source,
                  ...report,
                  duration_ms: durationMs,
                }),
              onFailure: () => log.error("auto-compaction failed", { session_id: sessionId }),
            },
            sessionId,
          );
          if (compaction.stopTurn) {
            await settleInterruptedBeforeProvider();
            return { kind: "settled" };
          }
          if (compaction.providerSessionReset) {
            effectiveProviderSessionId = null;
            log.info("auto-compacted session", {
              session_id: sessionId,
              model: effectiveRootModel,
              context_window_tokens: contextWindowTokensForModel(effectiveRootModel),
              context_window_fallback: !Object.hasOwn(CONTEXT_WINDOW_TOKENS_BY_MODEL, effectiveRootModel),
              window_fraction: autoCompactWindowFraction,
              effective_threshold_tokens: effectiveAutoCompactThreshold,
              context_tokens: contextSize.tokens,
              context_source: contextSize.source,
            });
          }
        }
      }
      if (await settleInterruptedBeforeProvider()) return { kind: "settled" };
      // Agent Fusion sees only the current request. Runtime capabilities come
      // from server facts and explicit bindings, never from prompt prose. Prior
      // task history is added later at the fresh provider-attempt boundary.
      let providerPrompt = prompt;
      let humanBrief: HumanBriefSettlementHook | null = null;
      if (!preTurnErr && session.purpose === "human_briefing") {
        const brief = await prepareHumanBriefTurn({ pool: deps.pool, sessionId, customerRequest: prompt });
        if (brief.kind === "held") {
          const settlement = await settleTurnTerminally(terminalSettlementContext, {
            kind: "pre_provider_abort",
            turnId: terminalDeliveryId,
            sessionId,
            taskId,
            error: brief.error,
          });
          if (!settlement.ackSafe) throw new Error("Held brief turn terminal bundle is not durable");
          return { kind: "settled" };
        }
        humanBrief = brief.settle;
        providerPrompt = brief.context.prompt;
      }
      if (await settleInterruptedBeforeProvider()) return { kind: "settled" };
      const connectorCalls = createTurnConnectorCallSink(deps.pool);
      // Videos the confined imagegen MCP produced this turn; their file cards are
      // registered against the ordering chat once the workspace has settled.
      const generatedVideos: ExtractedGeneratedVideo[] = [];
      // Files the replies link and images imagegen saved; a Drive turn end mirrors them first.
      const turnOutput = createTurnOutputObserver();
      const turnSpend = createTurnSpendMeter({
        rootProvider: session.provider,
        sessionRemainingUsd:
          turnBudgetState && turnBudgetState.budgetUsd !== null
            ? turnBudgetState.budgetUsd - turnBudgetState.spentUsd
            : null,
        isPauseRequested: () => budgetPauseRequested,
        onExhausted: () => {
          budgetPauseRequested = true;
          abortAgentTurn(
            ac,
            trialCeilingRefillsAt ? AGENT_TURN_ABORT_REASONS.TrialDailyUsed : AGENT_TURN_ABORT_REASONS.BudgetPause,
          );
        },
      });
      const requestBudgetPauseIfNeeded = (): void => turnSpend.requestPauseIfNeeded();
      // Aborted once run_agent children have spent the payer's balance under a
      // root Studio does not bound: they stop, and no new one starts.
      const childBalanceExhausted = new AbortController();
      const requestChildBudgetPauseIfNeeded = (): void => {
        requestBudgetPauseIfNeeded();
        const childBalanceLeft = turnSpend.childBalanceRemainingUsd();
        if (childBalanceLeft !== undefined && childBalanceLeft <= 0) childBalanceExhausted.abort();
      };
      const cursorTurnBudget =
        session.provider === "cursor"
          ? createCursorTurnBudgetTracker({
              sessionId,
              occurrenceId: payload.messageId,
              budgetGuard: deps.sessionBudgetGuard,
              abort: () => {
                abortAgentTurn(ac, AGENT_TURN_ABORT_REASONS.BudgetPause);
              },
              onPaused: () => {
                budgetPauseRequested = true;
              },
            })
          : null;
      const registry = deps.providerRegistry ?? createAgentProviderRegistry();
      const resolveRuntimeConfig =
        deps.resolveRuntimeConfig ??
        ((input) =>
          defaultResolveRuntimeConfig({
            ...input,
            pool: deps.pool,
            availableSavedSkillCatalogMaterializer: deps.availableSavedSkillCatalogMaterializer,
          }));
      const provider = usesThinCore
        ? createThinProvider(session.provider, deps.providerRegistry)
        : deps.queryFn
          ? undefined
          : registry.select(session.provider);
      // Clear provider continuity only while crossing from classic to thin.
      // Once thin owns the native CLI session, later thin turns resume it in
      // the persistent task sandbox instead of replaying bounded transcript.
      // Never restores an id a deferred or automatic compaction just cleared.
      if (thinRouting.providerSessionId === null) effectiveProviderSessionId = null;
      providerAuthRuntimeKind = runtimeBackendKind;
      turnLifecycle.runtimeBackend = runtimeBackendKind;
      const projectOnDrive = projectRunsOnDrive({
        backend: runtimeBackendKind,
        workspaceModelEnabled: claimedWorkspaceModelEnabled,
      });
      if (runtimeBackendKind === "vercel") {
        turnVm = resolveVercelTurnVm({
          taskId,
          projectId: taskProjectId,
          projectMode: projectOnDrive,
          storedSandboxName: taskSandboxName,
        });
        if (turnVm.projectVmProjectId) turnLeaseManager = projectVmLeases.managerFor(turnVm.projectVmProjectId);
      }
      const runnerRuntimeServerId = projectRuntimeServerId(runtimeAdmission);
      providerAuthRuntimeServerId = runnerRuntimeServerId;
      const hostPersonalAuthSingleWorkerAttested = deps.hostPersonalAuthSingleWorkerAttested === true;
      if (
        !runnerUnavailable &&
        runtimeBackendKind === "host" &&
        providerAuthSelection?.auth_source === "user_subscription" &&
        !hostPersonalAuthSingleWorkerAttested
      ) {
        throw new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.MaterializeFailed);
      }
      const turnLocks = await acquireTurnStartLocks({
        pool: deps.runtimeTurnLockPool,
        backend: runtimeBackendKind,
        taskId,
        projectId: taskProjectId,
        digitalOceanServerId: runnerRuntimeServerId,
        hostSubscriptionAuth: providerAuthSelection?.auth_source === "user_subscription",
        signal: ac.signal,
        waitMs: deps.runtimeTurnLockWaitMs,
        pollMs: deps.runtimeTurnLockPollMs,
      });
      if (turnLocks.status === RuntimeTurnTryLockStatus.Busy) {
        log.info("project-tree turn lease busy; requeueing", { task_id: taskId, project_id: taskProjectId });
        return { kind: "deferred", mode: "project_lock", delayMs: PROJECT_TREE_LEASE_BUSY_REQUEUE_DELAY_MS };
      }
      runtimeTurnLockLease = turnLocks.runtimeLease;
      projectTreeTurnLease = turnLocks.projectLease;
      preTurnErr ??= await resolveLockedProjectRuntimeRefusal(runtimeAdmission, deps.runtimeServerStore);
      // A remote turn's workspace push removes them on both sides; a host-lane
      // provider runs in the chat's own context, so remove them here instead.
      if (!preTurnErr && chatContextRoot && runtimeBackendKind === "host") {
        await removeChatContextProviderCredentialStores(session.cwd_path, chatContextRoot);
      }
      // Off its Drive, Files is the truth: re-seed a stale host folder under the whole-turn lease.
      if (!preTurnErr && taskProjectId && claimedWorkspaceModelEnabled && !projectOnDrive) {
        await deps.projectDrive?.prepareCopyRuntimeTree(taskProjectId, session.cwd_path, ac.signal);
      }
      // Vercel only: takes the project lock for seeding and the save window.
      const lockProjectTreeWindow = turnLocks.lockProjectTreeWindow;
      const lockSharedOnTurnSession = turnLocks.lockSharedOnSession;
      // Seeding can write the canonical tree, so it runs under its whole-turn or Vercel window lock.
      if (!preTurnErr && deps.pool && session.purpose !== "human_briefing") {
        const priorityProjectFileIds = promptAttachments.flatMap((attachment) => [
          attachment.fileId,
          ...(attachment.type === "image" && attachment.mask ? [attachment.mask.fileId] : []),
        ]);
        const seedLease = await lockProjectTreeWindow?.(ac.signal);
        try {
          const workspace = await (deps.seedWorkspace ?? seedWorkspaceFromTask)(deps.pool, {
            taskId,
            sessionId,
            cwdPath: session.cwd_path,
            chatContextRoot: chatContextRoot ?? undefined,
            priorityProjectFileIds,
            fallbackBrief: resolvedPrompt,
            projectTreeOnDrive: projectOnDrive,
          });
          workspacePromptContext = workspace.workspacePromptContext ?? null;
          await recordAgentSeedFileUsage(deps.pool, { taskId, sessionId, provenance: workspace.provenance });
        } finally {
          await seedLease?.release();
        }
      }
      // Advertise typed provisioning only on a broker-ready v17+/v10+ droplet.
      // The general capability preflight is resolved here too so root and
      // subagent prompts share the same profile.
      const provisioningCapabilityPrompt = runtimeProvisioningPromptFor({
        backendKind: runtimeBackendKind,
        bootstrapVersion: activeRuntime?.server.bootstrap_version,
        runnerVersion: activeRuntime?.server.runner_version,
        filesystemConfinementReadiness: activeRuntime?.server.provider_metadata?.[FILESYSTEM_CONFINEMENT_READINESS_KEY],
      });
      const backendCapabilityPrompt = await resolveRuntimeCapabilityPrompt(
        session.id,
        taskId,
        runtimeBackendKind,
        activeRuntime?.server.bootstrap_version,
        activeRuntime?.server.runner_version,
        activeRuntime?.server.provider_metadata?.[FILESYSTEM_CONFINEMENT_READINESS_KEY],
      );
      // One fail-closed audience verdict: in a shared chat the author's own
      // personal credentials still reach the turn, and each call using one is marked.
      const turnAudience = deps.pool
        ? await resolveTurnAudience(
            deps.pool,
            {
              sessionId,
              messageId: payload.messageId,
              serverOriginated: isLegacyDomainFollowUpTurn(payload),
            },
            log,
          )
        : { sharedChat: true, authorId: null, ownerName: null };
      const runtimeConfig = preTurnErr
        ? null
        : await resolveRuntimeConfig({
            session,
            payload,
            chatContextRoot,
            videoContext: promptVideoContext,
            videoStudioEnabled,
            runtimeCapabilityPrompt: backendCapabilityPrompt,
            projectOnDrive,
            projectFilesTreeMode: projectFilesTreeMode({ rolloutState: taskWorkspaceRolloutState, projectOnDrive }),
            cursorImagegenAvailable:
              session.provider === "cursor" &&
              cursorProviderEnabled() &&
              cursorRouteInIsolatedRuntimes() &&
              (runtimeBackendKind === "vercel" ||
                (isRunnerRuntimeProvider(runtimeBackendKind) &&
                  activeRuntime !== null &&
                  deps.runtimeTokenStore !== undefined)),
            runtimeBackendKind,
            personalAuthorId: turnAudience.authorId,
          });
      const projectChats =
        runtimeConfig && (await buildTurnToolConfig(runtimeConfig, deps, session, payload.messageId, ac.signal));
      const appsTurn =
        projectChats &&
        (await runtimeConfigWithAppsTool(projectChats.config, deps.appsRuntime, session, {
          payload,
          runtimeBackendKind,
        }));
      const skillConfig = appsTurn?.config ?? null;
      let effectiveSavedSkillCatalogStatus = skillConfig?.savedSkillCatalogStatus;
      if (await settleInterruptedBeforeProvider()) return { kind: "settled" };
      // Everything from here until `runtime_acquired` below is this turn's
      // runtime acquisition. The marker lets the outer catch name a failure in
      // that exact window with the vocabulary the routing contract already
      // declared, rather than the one `sandbox_acquire_failure` every terminal
      // path in `acquireChatSandbox` collapses onto.
      acquiringRuntime = !preTurnErr;
      // Where the broker never sees the turn's model traffic — a person's own
      // server, the host runtime, a Vercel turn on a personal subscription or
      // custom proxy — the worker records that the provider ran.
      const runtimeServerReplayFence = preTurnErr
        ? null
        : await openWorkerProviderRunFence({
            runtime: runtimeBackendKind,
            authSource: providerAuthSelection?.auth_source ?? null,
            fence: deps.runtimeServerReplayFence,
            pool: deps.pool,
            turn: { sessionId, turnId: payload.messageId },
          });
      if (!preTurnErr && isRunnerRuntimeProvider(runtimeBackendKind) && activeRuntime && deps.runtimeTokenStore) {
        const sandboxAcquireStartedAt = Date.now();
        const sandbox = await new DigitalOceanDropletBackend({
          server: activeRuntime.server,
          tokenStore: deps.runtimeTokenStore,
          workspaceRoot: activeRuntime.attachment.workspace_path,
          transport: deps.runtimeRunnerTransport,
          commandSessionId: sessionId,
          onHealthProbeFailure: reportRunnerUnreachable,
        })
          .acquireRevocable({
            name: runtimeServerName(activeRuntime.server.id),
            persistent: true,
            fromSnapshotId: null,
          })
          .then((lease) => {
            runtimeProxyTokenIds.push(lease.tokenId);
            return lease.sandbox;
          })
          .finally(() => {
            timingMarks.mark(
              TURN_TIMING_FIELD_NAMES.sandboxAcquireMs,
              Math.max(0, Date.now() - sandboxAcquireStartedAt),
            );
          });
        // Revocable per-audience `rt_` broker tokens, NOT a stateless `sbx_`
        // token: code on the user-controlled Droplet can read the tokens from
        // env, so they must die with the server (suspend / delete / billing
        // termination fail closed in verify) and at turn end (finally below).
        const proxyTokens = await issueRuntimeProxyTokens(deps.runtimeTokenStore, {
          teamId: activeRuntime.server.team_id,
          serverId: activeRuntime.server.id,
          projectId: activeRuntime.server.project_id,
          sessionId,
          turnId: payload.messageId,
        });
        runtimeProxyTokenIds.push(...proxyTokens.ids);
        cursorTurnLifecycle?.activateRuntime({
          tokenId: proxyTokens.llmCursorId,
          serverId: activeRuntime.server.id,
          sandboxName: runtimeServerName(activeRuntime.server.id),
          revoke: () => deps.runtimeTokenStore?.revoke(proxyTokens.llmCursorId) ?? Promise.resolve(),
        });
        acq = {
          sandbox,
          sandboxName: runtimeServerName(activeRuntime.server.id),
          proxyTokens: proxyTokens.tokens,
        };
      } else if (!preTurnErr && runtimeBackendKind === "vercel") {
        if (!deps.pool) {
          throw new Error("Durable sandbox provider admission pool is unavailable");
        }
        const projectVmProjectId = turnVm?.projectVmProjectId ?? null;
        // No turn of this project runs here: its computer may have to wake (and its Drive bootstrap).
        if (projectVmProjectId && deps.projectDrive && !projectVmLeases.hasAttachedTurn(projectVmProjectId)) {
          preparingProjectComputer = await appendRuntimePreparationLifecycle(sessionId, "project_computer").then(
            () => true,
            (error) => {
              log.warn("project computer preparation row was not written", {
                session_id: sessionId,
                error: String(error),
              });
              return false;
            },
          );
        }
        const checkout = await acquireVercelTurnRuntime({
          pool: deps.pool as PgPool,
          leaseManager: turnLeaseManager,
          sessionId,
          taskId,
          projectId: taskProjectId,
          // The chat creator, not the turn actor: a warm lease is reused across turns
          // from different senders and refuses a changed owner (SandboxLeaseIdentityError).
          userId: taskCreatedBy ?? UNKNOWN_SANDBOX_LEASE_OWNER,
          turnId: payload.messageId,
          storedSandboxName: taskSandboxName,
          vm: turnVm ?? resolveVercelTurnVm({ taskId, projectId: null, projectMode: false, storedSandboxName: null }),
          projectVm: projectVmProjectId
            ? {
                leases: projectVmLeases,
                lockLifecycleShared: () =>
                  lockSharedOnTurnSession(projectVmLifecycleLockKey(projectVmProjectId), { signal: ac.signal }),
                abortTurn: (reason) => ac.abort(reason),
              }
            : undefined,
          snapshotId: cfg.sandboxBaseSnapshotId ?? null,
          proxyPublicBaseUrl: cfg.sandboxProxyPublicBaseUrl,
          signal: ac.signal,
          runtimeTaskLockHeld: runtimeTurnLockLease !== null,
          appRuntimeOperationLockPool: deps.appRuntimeOperationLockPool,
          checkoutGeneration: deps.sandboxProviderCheckoutGeneration,
          readQuotaVerdict,
          providerAuthSelection,
          turnActorUserId,
          turnUsageContexts: sandboxTurnUsageContext,
          sessionUsageContexts: sandboxLastUsageContext,
          activateCursorSandbox: cursorTurnLifecycle
            ? (proxyToken, sandboxName) => cursorTurnLifecycle.activateSandbox(proxyToken, sandboxName)
            : undefined,
          log,
          onAcquireMs: (ms) => timingMarks.mark(TURN_TIMING_FIELD_NAMES.sandboxAcquireMs, ms),
          onCheckout: (checkout) => {
            warmLeaseCheckout = checkout;
            hasOwnedWarmLease = true;
            acq = checkout.acq;
          },
          onHeartbeat: (heartbeat) => {
            sandboxTimeoutHeartbeat = heartbeat;
          },
        });
        // Same values the callback already stored; restated so control flow sees them.
        warmLeaseCheckout = checkout;
        acq = checkout.acq;
      }
      const gatedRunnerMcp = runnerMcpBundleGate({
        mcpServers: skillConfig?.mcpServers,
        backendKind: runtimeBackendKind,
        server: activeRuntime?.server ?? null,
        proxyTokens: acq?.proxyTokens,
        log,
        logFields: {
          session_id: sessionId,
          task_id: taskId,
        },
      });
      // Settled here, at acquisition, and deliberately BEFORE the workspace
      // seed: the existing `sandbox acquired` line further down fires after the
      // seed and carries neither a session nor a route, so it cannot answer
      // "did the runtime come up?" separately from "was the workspace ready?" —
      // exactly the question the Fable High incident left unanswerable. A host
      // turn acquires nothing and says so.
      settleRuntimeAcquisition();
      // On a project VM the agent works directly on the project Drive: it is
      // bootstrapped (and, on a VM this turn woke, mirrored) before anything runs.
      let projectDriveTurn: ProjectDriveTurn | null = null;
      if (!preTurnErr && acq && turnVm?.projectVmProjectId && deps.projectDrive) {
        projectDriveTurn = await startProjectDriveTurn({
          runtime: deps.projectDrive,
          projectId: turnVm.projectVmProjectId,
          woke: warmLeaseCheckout?.reused === false,
          publisher: { taskId, sessionId },
        });
        chatTurnIgnore = projectDriveTurn.ignore;
      }
      const driveGitRepository = projectDriveTurn?.gitRepository;
      if (preparingProjectComputer) {
        preparingProjectComputer = false;
        await appendRuntimePreparationLifecycle(sessionId, null).catch((error) =>
          log.warn("project computer ready row was not written", { session_id: sessionId, error: String(error) }),
        );
      }
      // Studio-funded thin Codex uses only the host key-swap broker. Validate
      // after checkout (where the token is minted) but before workspace seed,
      // Agent Fusion, or provider execution. Personal-direct auth is unchanged.
      if (!preTurnErr && usesThinCore && session.provider === "codex") {
        assertThinCodexAuthSource(providerAuthSelection?.auth_source, acq?.proxyTokens?.llmOpenai ?? acq?.proxyToken);
      }
      const initialFilesystemPolicy = preTurnErr
        ? undefined
        : initialTurnFilesystemPolicy({
            runtimeBackendKind,
            runnerVersion: activeRuntime?.server.runner_version ?? null,
            runtimeRoot: acq?.sandbox.workspaceRoot,
            workspaceModelEnabled: claimedWorkspaceModelEnabled,
            taskId,
            sessionId,
            projectId: taskProjectId,
            cwdPath: session.cwd_path,
            chatContextRoot,
          });
      chatTurnFilesystemPolicy = initialFilesystemPolicy;
      // A human briefing has every provider tool disabled, so it is never
      // seeded or pulled; the host project remains entirely out of the turn.
      const bridgesWorkspace = session.purpose !== "human_briefing";
      let pushed: WorkspaceBridgeResult | null = null;
      if (acq && bridgesWorkspace && skillConfig) {
        // Seed from host cwd, the durable project truth; a sandbox filesystem
        // is only the runtime copy and may disappear between turns.
        const admission = await admitInitialSavedSkillSandbox({
          sandbox: acq.sandbox,
          workspaceDir: session.cwd_path,
          provider: session.provider,
          chatContextRoot,
          filesystemPolicy: initialFilesystemPolicy,
          // A thin turn's prompt advertises no saved-skill catalog. Thin Codex
          // still finds the catalog files the seed delivers into CODEX_HOME.
          savedSkillCatalogStatus: usesThinCore ? undefined : effectiveSavedSkillCatalogStatus,
          includeSavedSkillCatalog: capabilitySeedSuppressed ? false : skillConfig.savedSkillCatalogStatus === "ready",
          suppressCapabilitySeed: capabilitySeedSuppressed,
          restoreRequired: runtimeBackendKind === "vercel" && acq.sandbox.workspaceRestoreRequired === true,
          warmLeaseReused: await resolveWorkspaceRuntimeReuse({
            runtimeBackendKind,
            sandbox: acq.sandbox,
            vercelWarmLeaseReused: warmLeaseCheckout?.reused === true,
            cwdPath: session.cwd_path,
            chatContextRoot,
          }),
          marks: timingMarks,
          seedDependencies: deps,
          ...(deps.seedSandboxCapabilities ? { seedCapabilities: deps.seedSandboxCapabilities } : {}),
          onWorkspaceContextIncomplete: async (error) => {
            workspaceBridgeLeaseQuarantineRequired = true;
            await recordBridgeDiagnosis(error);
          },
          onWorkspacePushFailure: (error) => {
            log.warn("sandbox seed (push) failed", { task_id: taskId, error: formatErrorChain(error) });
          },
          onCapabilitySeedFailure: (error) => {
            log.warn("sandbox capabilities seed failed", {
              task_id: taskId,
              error: String(error),
            });
          },
          onCapabilityAdmissionFailure: async () => {
            // The workspace push was awaited above before fencing the runtime.
            // Nothing may pull from or reuse a runtime whose private catalog
            // cleanup or static capability restoration was not proven.
            workspaceBridgeLeaseQuarantineRequired = true;
            workspacePullProhibited = true;
          },
        });
        pushed = admission.pushed;
        effectiveSavedSkillCatalogStatus = admission.savedSkillCatalogStatus;
        log.info("sandbox acquired", {
          task_id: taskId,
          sandbox_name: acq.sandboxName,
          files_pushed: pushed?.count ?? 0,
          push_skipped: pushed?.skipped ?? {},
          capabilities_seeded: admission.seeded.count,
          capabilities_seed_skipped: admission.seeded.skipped,
        });
        if (runtimeBackendKind === "vercel" && acq.sandbox.workspaceRestoreRequired === true) {
          try {
            await completeRequiredWorkspaceRestore(acq.sandbox, pushed, session.cwd_path);
          } catch (restoreError) {
            workspaceBridgeLeaseQuarantineRequired = true;
            if (!warmLeaseCheckout) {
              throw new Error("Persistent sandbox workspace restore lost its warm lease", { cause: restoreError });
            }
            const restoreCheckout = warmLeaseCheckout;
            const restoreSandbox = acq.sandbox;
            let quarantineResult: Awaited<ReturnType<SandboxWarmLeaseManager["quarantine"]>>;
            try {
              quarantineResult = await turnLeaseManager.quarantine(restoreCheckout, {
                // Snapshot provenance already persisted this sandbox as requiring
                // canonical restore. If that durable state is uncertain, the warm
                // lease manager still takes its unmarked fail-closed destroy path.
                markQuarantined: async () => {
                  if (restoreSandbox.workspaceRestoreState !== "incomplete") {
                    throw new Error("Persistent sandbox workspace restore quarantine state is uncertain");
                  }
                },
                destroyImmediately: true,
              });
            } finally {
              stopSandboxTimeoutHeartbeat();
            }
            if (quarantineResult?.destroyed !== true) {
              throw new Error("Persistent sandbox workspace restore quarantine did not destroy the lease", {
                cause: restoreError,
              });
            }
            warmLeaseCheckout = null;
            acq = null;
            throw restoreError;
          }
        }
      }

      // Tag droplet-turn usage rows with the runtime server (migration 144) so
      // runtime LLM spend is separable from ordinary chat/generation usage and
      // the proxy-floor sweep can net observed vs reported per server.
      // Every row names the turn, so it bills the team the turn was admitted against.
      const baseUsageCtx: UsageContext =
        isRunnerRuntimeProvider(runtimeBackendKind) && activeRuntime
          ? { sessionId, turnMessageId: payload.messageId, runtimeServerId: activeRuntime.server.id }
          : { sessionId, turnMessageId: payload.messageId };
      const studioUsageCtx: UsageContext = {
        ...baseUsageCtx,
        ...(turnActorUserId ? { actorUserId: turnActorUserId } : {}),
        ...(providerAuthSelection
          ? {
              providerAuthSelectionId: providerAuthSelection.id,
              actorUserId: providerAuthSelection.actor_user_id_snapshot,
            }
          : {}),
        authSource: "studio",
        fundingSource: "studio",
      };
      const rootUsageCtx: UsageContext = providerAuthSelection
        ? {
            ...studioUsageCtx,
            authSource: providerAuthSelection.auth_source,
            fundingSource: providerAuthSelection.funding_source,
          }
        : studioUsageCtx;
      // Media billing authority. On a brokered runtime the charge is what the
      // host /proxy/openrouter broker saw the upstream bill for this session,
      // so a forged or replayed provider tool result settles nothing.
      const turnMediaSpend = createTurnMediaSpend({
        runtimeBackendKind,
        ledger: deps.brokeredMediaLedger,
        sessionId,
        recordBrokeredCharge: (entry) => {
          turnSpend.addMedia(entry.charge.costUsd);
          recordBrokeredSpend({
            costAggregator: deps.costAggregator,
            sessionId,
            usageCtx: studioUsageCtx,
            entry,
            onPersistenceFailure: (charge) =>
              log.error("brokered media usage persistence failed", {
                event: "brokered_media_usage_persistence_failed",
                task_id: taskId,
                session_id: sessionId,
                media_kind: charge.kind,
                model: charge.model,
              }),
          });
        },
        recordProviderReportedSpend: (usage) => {
          turnSpend.addMedia(usage.costUsd);
          requestBudgetPauseIfNeeded();
          deps.costAggregator?.recordImageGenCost(
            sessionId,
            usage.model,
            usage.costUsd,
            studioUsageCtx,
            usage.type === "video_gen" ? "video_gen" : "image_gen",
            usage.type === "video_gen" && usage.toolUseId
              ? {
                  idempotencyKey: mcpMediaUsageIdempotencyKey(sessionId, usage.toolUseId),
                  costUsdSource: usage.costSource,
                  onPersistenceOutcome: (recorded) => {
                    if (recorded) return;
                    log.error(
                      "video generation usage persistence failed",
                      videoUsagePersistenceFailureEventFields(taskId, sessionId, usage),
                    );
                  },
                }
              : undefined,
          );
        },
        onSpendSettled: requestBudgetPauseIfNeeded,
        onLedgerUnavailable: (error) =>
          log.error("brokered media settlement could not read the host ledger", {
            task_id: taskId,
            session_id: sessionId,
            error: String(error),
          }),
        onLedgerMissing: () =>
          log.error("brokered media spend has no host ledger to settle against", {
            task_id: taskId,
            session_id: sessionId,
            runtime: runtimeBackendKind,
          }),
      });
      const runtimeCapabilityPrompt = combineRuntimeCapabilityPrompts(
        skillConfig?.runtimeCapabilityPrompt ?? "",
        provisioningCapabilityPrompt,
      );
      const currentRuntimeCapabilityPromptDigest = runtimeCapabilityPromptDigest(runtimeCapabilityPrompt);
      const previousRuntimeCapabilityPromptDigest =
        typeof session.provider_options[RUNTIME_CAPABILITY_PROMPT_DIGEST_OPTION] === "string"
          ? session.provider_options[RUNTIME_CAPABILITY_PROMPT_DIGEST_OPTION]
          : null;
      const shouldRepeatRuntimeCapabilityPrompt =
        effectiveProviderSessionId !== null &&
        currentRuntimeCapabilityPromptDigest !== previousRuntimeCapabilityPromptDigest;
      const providerAuthRuntime = deps.providerAuthRuntime;
      const scriptedProvider =
        session.provider === "claude" || session.provider === "codex" || session.provider === "opencode"
          ? session.provider
          : null;
      const cursorFakeBrokerConfig =
        session.provider === "cursor" ? resolveCursorFakeBrokerConfig(process.env, taskProjectIsTest) : null;
      const prepareRootProviderExecution =
        (scriptedTurnConfig && scriptedProvider) ||
        cursorFakeBrokerConfig ||
        (providerAuthRuntime && (session.provider === "claude" || session.provider === "codex"))
          ? async () => {
              const ensureScriptedTurn = async () => {
                if (!scriptedTurnConfig || !scriptedProvider) return;
                activeScriptedTurn ??= await materializeScriptedTurn({
                  provider: scriptedProvider,
                  scopeId: sessionId,
                  runtimeKind: runtimeBackendKind,
                  workingRoot: initialFilesystemPolicy
                    ? agentFilesystemPolicyWorkingRoot(initialFilesystemPolicy)
                    : session.cwd_path,
                  sandbox: acq?.sandbox ?? null,
                  config: scriptedTurnConfig,
                  onUnverifiedRollback: markScriptedTurnCleanupFailure,
                });
              };
              if (cursorFakeBrokerConfig) {
                activeCursorFakeBroker ??= await materializeCursorFakeBroker({
                  scopeId: sessionId,
                  runtimeKind: runtimeBackendKind,
                  workingRoot: initialFilesystemPolicy
                    ? agentFilesystemPolicyWorkingRoot(initialFilesystemPolicy)
                    : session.cwd_path,
                  sandbox: acq?.sandbox ?? null,
                  config: cursorFakeBrokerConfig,
                });
              }
              const filesystemPolicyWithTrustedRoots = (providerAuthRoot?: string) =>
                initialFilesystemPolicy
                  ? withAgentFilesystemAuthReadRoots(
                      initialFilesystemPolicy,
                      [providerAuthRoot, activeScriptedTurn?.authReadRoot, activeCursorFakeBroker?.authReadRoot].filter(
                        (root): root is string => root !== undefined,
                      ),
                    )
                  : initialFilesystemPolicy;
              if (activeProviderAuthTurn) {
                await ensureScriptedTurn();
                const credentialDigest =
                  activeProviderAuthTurn.providerAuth.source === "user_subscription"
                    ? activeProviderAuthTurn.providerAuth.scriptedCredentialSha256
                    : undefined;
                return {
                  providerAuth: activeProviderAuthTurn.providerAuth,
                  ...providerProcessScope.launchOptions(),
                  ...(activeScriptedTurn
                    ? {
                        scriptedTurn: withScriptedTurnCredentialDigest(
                          activeScriptedTurn.authorization,
                          credentialDigest,
                        ),
                      }
                    : {}),
                  filesystemPolicy: filesystemPolicyWithTrustedRoots(
                    activeProviderAuthTurn.source === "user_subscription"
                      ? (activeProviderAuthTurn.credentialLease.authReadRoot ??
                          activeProviderAuthTurn.credentialLease.authHome)
                      : undefined,
                  ),
                };
              }
              if (activeCursorFakeBroker) {
                return {
                  cursorFakeBroker: activeCursorFakeBroker.authorization,
                  filesystemPolicy: filesystemPolicyWithTrustedRoots(),
                };
              }
              if (!providerAuthRuntime) {
                await ensureScriptedTurn();
                return activeScriptedTurn
                  ? {
                      scriptedTurn: activeScriptedTurn.authorization,
                      filesystemPolicy: filesystemPolicyWithTrustedRoots(),
                    }
                  : undefined;
              }
              activeProviderAuthTurn = await providerAuthRuntime.materialize({
                selection: providerAuthSelection,
                model: effectiveRootModel,
                taskId,
                sessionId,
                runtimeKind: runtimeBackendKind,
                cwd: initialFilesystemPolicy
                  ? agentFilesystemPolicyWorkingRoot(initialFilesystemPolicy)
                  : session.cwd_path,
                filesystemPolicy: initialFilesystemPolicy,
                sandbox: acq?.sandbox ?? null,
                warmLeaseOwned:
                  runtimeBackendKind === "vercel" && warmLeaseCheckout !== null && warmLeaseCheckout.acq === acq,
                abortController: ac,
                exclusiveRuntimeLease: !isRunnerRuntimeProvider(runtimeBackendKind) || runtimeTurnLockLease !== null,
                runtimeServerId: providerAuthRuntimeServerId,
                sandboxName: acq?.sandboxName ?? null,
              });
              providerProcessScope.adopt(
                activeProviderAuthTurn.source === "user_subscription" ? activeProviderAuthTurn.processGeneration : null,
              );
              personalProviderAuthMaterialized = activeProviderAuthTurn.source === "user_subscription";
              if (activeProviderAuthTurn.source === "user_subscription" && initialFilesystemPolicy) {
                // The turn end then keeps the login's turn home for its release (`endVercelChatTurn`).
                chatTurnFilesystemPolicy = withAgentFilesystemAuthReadRoots(initialFilesystemPolicy, [
                  activeProviderAuthTurn.credentialLease.authReadRoot ??
                    activeProviderAuthTurn.credentialLease.authHome,
                ]);
              }
              await ensureScriptedTurn();
              if (activeProviderAuthTurn?.source === "user_subscription") {
                unregisterProviderAccountInterrupt = deps.interruptRegistry?.registerProviderAccount(
                  activeProviderAuthTurn.prepared.accountId,
                  ac,
                  providerAccountSettled,
                );
              }
              return {
                providerAuth: activeProviderAuthTurn.providerAuth,
                ...providerProcessScope.launchOptions(),
                ...(activeScriptedTurn
                  ? {
                      scriptedTurn: withScriptedTurnCredentialDigest(
                        activeScriptedTurn.authorization,
                        activeProviderAuthTurn.providerAuth.source === "user_subscription"
                          ? activeProviderAuthTurn.providerAuth.scriptedCredentialSha256
                          : undefined,
                      ),
                    }
                  : {}),
                filesystemPolicy: filesystemPolicyWithTrustedRoots(
                  activeProviderAuthTurn.source === "user_subscription"
                    ? (activeProviderAuthTurn.credentialLease.authReadRoot ??
                        activeProviderAuthTurn.credentialLease.authHome)
                    : undefined,
                ),
              };
            }
          : undefined;
      const cursorFusionWorkerHooks = createCursorFusionWorkerHooks({
        sessionId,
        messageId: payload.messageId,
        attemptIndex: tokenUsageAttemptIndex(job.attempts),
        taskProjectId,
        budgetGuard: deps.sessionBudgetGuard,
        pool: deps.pool,
        abort: () => {
          abortAgentTurn(ac, AGENT_TURN_ABORT_REASONS.BudgetPause);
        },
        signal: ac.signal,
        onPaused: () => {
          budgetPauseRequested = true;
        },
        rootBudgetPaused: turnBudgetState?.paused ?? false,
        prompt: providerPrompt,
        imageModel: payload.imageModel,
        hasVideoContext: promptVideoContext != null,
        hasImageAttachment: promptAttachments.some((attachment) => attachment.type === "image"),
        skillSlugs: Array.isArray(skillConfig?.skills) ? skillConfig.skills : [],
        bindingLocked: payload.authSourceOverride === "studio",
        managedCodexRoute: isManagedCodexRoute(managedCodexRoute?.route),
        runtimeBackendKind,
        reasoningEffort: payload.reasoningEffort,
        recordChildSpend: (occurrenceId, provider, usd) => turnSpend.recordChild(occurrenceId, provider, usd),
        settleChildSpend: (occurrenceId) => turnSpend.settleChild(occurrenceId),
        requestBudgetPauseIfNeeded: requestChildBudgetPauseIfNeeded,
        costAggregator: deps.costAggregator,
        sessionCostGuardEnabled,
        observeAdminCost,
        studioUsageCtx,
        childProxy: providerAuthRuntime
          ? {
              runtime: providerAuthRuntime,
              taskId,
              personalAuthEligible,
              authSourceOverride: payload.authSourceOverride,
              runtimeBackendKind,
              onFinalizationFailure: applyProviderAuthFinalizationPatch,
            }
          : null,
        thinProviderId:
          usesThinCore && !(session.provider === "codex" && providerAuthSelection?.auth_source === "user_subscription")
            ? session.provider
            : null,
        log,
      });

      // The runtime is acquired, the MCP set and filesystem policy for this turn
      // are settled, and nothing has reached a provider yet — the only moment a
      // stored decision can be checked against the runtime it actually got
      // rather than the runtime class it was admitted for, which is what makes
      // that class-level admission honest (queue/turn-route-revalidation.ts).
      //
      // Both halves of this block matter: the check now covers a chat turn's
      // persisted decision as well as a scheduled one, and the accepted routeId
      // is kept rather than discarded so `route_accepted` can name the route it
      // accepted. Before chat turns persisted a decision, `route_id` was
      // necessarily null on them; it no longer is.
      if (!preTurnErr && deps.pool) {
        turnLifecycle.routeId = await assertStoredRoutesStillHold(deps.pool, {
          scheduledRunExecutionId: payload.scheduledRunExecutionId,
          messageId: payload.messageId,
          // The turn that was actually claimed, so a decision about a different
          // one cannot be accepted as this turn's receipt.
          session: {
            sessionProvider: session.provider,
            effectiveModel: effectiveRootModel,
            requestedProvider: payload.requestedProvider,
            requestedModel: payload.requestedModel,
          },
          facts: acquiredRuntimeRouteFacts({
            provider: session.provider,
            sandboxAcquired: Boolean(acq?.sandbox),
            filesystemPolicyCarried: initialFilesystemPolicy !== null,
            deliveredMcpServers: Object.keys(gatedRunnerMcp.mcpServers ?? {}),
            // The credential this turn actually resolved to. Without it a turn
            // running on the user's own Claude/Codex account would be refused
            // `auth_unavailable` on any deployment holding no Studio service
            // key — refusing a route that is genuinely available, which is the
            // inverse of the substitution this contract exists to stop.
            personalCredentialsActive:
              providerAuthSelection?.auth_source === "user_subscription" ||
              providerAuthSelection?.auth_source === "custom_proxy",
            managedCodexRoute: isManagedCodexRoute(managedCodexRoute?.route),
          }),
        });
      }
      // The last gate before the provider. For a scheduled fire this records
      // the instance-level revalidation above; for a chat turn there is no
      // persisted decision to re-check (`resolveRoute` is called only by the
      // scheduling service), so `route_id` is null and the route is identified
      // by the provider/model pair on the same line. Either way the fact is
      // "this turn's route is admitted and nothing has reached a provider yet".
      if (!preTurnErr) {
        recordSandboxLifecycle("route_accepted", turnLifecycle, {
          gate: "pre_provider",
          scheduled_run_execution_id: payload.scheduledRunExecutionId ?? null,
        });
      }
      // Studio-funded turns of every provider stop at whatever is left of the
      // payer's allowance (see turn-spend-meter.ts). A session ceiling, when a
      // deployment configures one, applies on top: the tighter of the two wins.
      // A personal subscription is the user's own provider account, so Studio
      // bounds nothing there — neither the balance nor a session ceiling.
      const studioFunded = providerAuthSelection?.funding_source !== "personal_subscription";
      const turnQuota = !preTurnErr && studioFunded ? await readQuotaVerdict() : null;
      const spendBounds = studioFunded
        ? [turnQuota?.remainingUsd, turnBudgetState?.remainingUsd].filter(
            (bound): bound is number => typeof bound === "number",
          )
        : [];
      turnSpend.setCeiling(spendBounds.length > 0 ? Math.min(...spendBounds) : undefined);
      // A free trial's ceiling is today's allowance, not a check-in: unless a
      // tighter session ceiling binds first, reaching it is a trial stop.
      trialCeilingRefillsAt =
        turnQuota?.trial &&
        typeof turnQuota.remainingUsd === "number" &&
        turnQuota.remainingUsd === Math.min(...spendBounds)
          ? turnQuota.trial.refillsAt
          : null;
      trialCeilingEndsAt =
        turnQuota?.trial &&
        typeof turnQuota.remainingUsd === "number" &&
        turnQuota.remainingUsd === Math.min(...spendBounds)
          ? (turnQuota.trial.endsAt ?? null)
          : null;

      // Resolved once per turn: the sender's own GitHub, or none. It fails open
      // with a warning, so a broken stored token never fails the chat turn.
      const gitCredential = deps.pool
        ? await resolveTurnGitCredential(
            deps.pool,
            {
              taskId,
              sessionId,
              messageId: payload.messageId,
              personalEligible: personalAuthEligible,
            },
            log,
          )
        : null;
      // The keys this turn may use (Project > User > Team); fails open with a warning.
      const keychainSandbox = keychainTurnSandbox(runtimeBackendKind, acq?.sandboxName);
      const keychainInput = { taskId, sessionId, messageId: payload.messageId, projectId: taskProjectId };
      const keychain = deps.pool
        ? await resolveTurnKeychain(
            deps.pool,
            { ...keychainInput, personalEligible: personalAuthEligible, sandbox: keychainSandbox },
            log,
          )
        : emptyKeychain();
      // Custom MCP header values (per-person bearers, API keys) join the turn mask the loop already applies.
      if (runtimeConfig?.maskValues) addTurnSecrets(keychain, runtimeConfig.maskValues);
      // The project VM's sealed headers, pushed before the agent starts (`turn-sealed-policy.ts`).
      if (!preTurnErr && keychain && deps.pool) {
        const sealed = { projectId: taskProjectId, sandbox: acq?.sandbox, publicEgress: keychainSandbox.publicEgress };
        await applyTurnSealedPolicy({ pool: deps.pool, keychain, log, ...sealed });
      }
      // One line saying the project's other chats exist (the agent reads them
      // on demand), one naming this author's connected apps, and one naming the
      // models run_agent can start. Native resume and fresh sessions share them.
      // A resumed provider transcript never saw the recap Studio added under the
      // last reply; a fresh session reads it in the replayed history instead.
      const recapNote =
        deps.pool && effectiveProviderSessionId !== null
          ? buildRecapTurnNote(await loadLatestReplyRecap(deps.pool, taskId).catch(() => null))
          : "";
      // Once per turn, outside the per-attempt builder, so a recovery re-entry keeps the run_agent caps.
      const runAgentHost = runAgentTurnHost(deps, session, {
        ...turnAuthor,
        sharedTreeRefusal: sharedTreeSubAgentRefusal({
          runtimeBackendKind,
          runnerVersion: activeRuntime?.server.runner_version,
          filesystemPolicyKind: initialFilesystemPolicy?.kind ?? null,
        }),
        // Each child is checked against the payer's live quota as it starts; one on the
        // person's own proxy is told apart only at launch, so it is admitted too and spends none.
        childSpend: {
          readBalance: childBalanceReader({
            turnSpend,
            studioFunded,
            readQuota: async () =>
              deps.checkQuota && turnActorUserId ? deps.checkQuota(turnActorUserId, turnPayerTeamId) : null,
          }),
          balanceExhausted: childBalanceExhausted.signal,
        },
      });
      const subAgents = projectChats
        ? ((await runAgentHost?.modelsNote(projectChats.config, runtimeBackendKind)) ?? "")
        : "";
      const turnNotes = [projectChats?.pointer, appsTurn?.pointer, subAgents, recapNote].filter(Boolean).join("\n\n");
      if (turnNotes) providerPrompt = `${turnNotes}\n\n${providerPrompt}`;
      const driveCopyPending = buildDriveCopyPendingNote(projectDriveTurn?.owedPaths ?? []);
      if (driveCopyPending) providerPrompt = `${driveCopyPending}\n\n${providerPrompt}`;
      turnContextPreamble = [driveCopyPending, turnNotes].filter(Boolean).join("\n\n");
      const turnChatContextRoot =
        initialFilesystemPolicy?.kind === "agent_project_and_context_v1"
          ? initialFilesystemPolicy.contextRoot
          : chatContextRoot;
      // The free trial's policy for the person who sent this turn, read with
      // the same helper the admission used, so the root's tier and its
      // children's are judged by one policy. A child inherits the root's tier,
      // and the root's tier may be one its model pins (Kimi K3 runs only at
      // Extra High); the trial caps each child on the child's own model.
      const trialModelPolicy =
        !preTurnErr && deps.pool && turnSenderUserId ? await readTrialModelPolicy(deps.pool, turnSenderUserId) : null;
      // Proposals an earlier Fusion panel saved because its parent never ran (#2181).
      const savedFusionPanels =
        !preTurnErr && deps.pool ? await savedFusionPanelsForTurn(deps.pool, { taskId, ...turnAuthor }) : null;
      const buildTurnInput = (
        sdkSessionId: string | null,
        startSeq: number,
        recovery?: SandboxRecoveryBuildContext,
      ): RunAgentTurnInput => {
        if (recovery?.kind === "provider_continuation") turnSpend.beginContinuation();
        return {
          executionProfile: session.purpose,
          continuesDroppedRun: recovery?.kind === "provider_continuation",
          sessionId,
          turnMessageId: payload.messageId,
          ...savedFusionPanels,
          sdkSessionId,
          providerSessionId: sdkSessionId,
          provider,
          // Personal thin Codex keeps Fusion children on Studio-funded classic
          // adapters. Studio thin Codex and thin Claude keep the thin root's
          // provider-native child behavior.
          agentProviderRegistry:
            usesThinCore && session.provider === "codex" && providerAuthSelection?.auth_source === "user_subscription"
              ? registry
              : undefined,
          runAgentHost,
          cwd: initialFilesystemPolicy ? agentFilesystemPolicyWorkingRoot(initialFilesystemPolicy) : session.cwd_path,
          hostWorkspaceRoot: session.cwd_path,
          ...(driveGitRepository !== undefined ? { workspaceHasGitRepository: driveGitRepository } : {}),
          // Only a host turn writes into the host folder while it runs. A Vercel or
          // runner turn's writes arrive through its end-of-turn pull, after the
          // watcher stopped (and under the short Vercel fence other chats save into
          // that folder meanwhile), so its file cards come from its own write tools.
          watchWorkspace: hostWatcherSeesTurnWrites(runtimeBackendKind),
          chatContextRoot: turnChatContextRoot,
          workspacePromptContext,
          ...providerAttemptPrompts(recovery, providerPrompt, buildFreshProviderPrompt),
          userProfileContext,
          promptAttachments,
          promptVideoContext,
          promptArtifactContext,
          abortSignal: ac.signal,
          maxBudgetUsd: turnSpend.providerBudgetUsd(),
          idleTimeoutMs: turnIdleTimeoutMs,
          startSeq,
          queryFn: deps.queryFn,
          ...(deps.watcherFactory ? { watcherFactory: deps.watcherFactory } : {}),
          model: effectiveRootModel,
          reasoningEffort: payload.reasoningEffort,
          trialModelPolicy,
          allowedTools: skillConfig?.allowedTools,
          disallowedTools: skillConfig?.disallowedTools,
          mcpServers: gatedRunnerMcp.mcpServers,
          settingSources: skillConfig?.settingSources,
          permissionMode: skillConfig?.permissionMode,
          // Codex lists its skills only as a short alias, so the prompt names
          // paths that open from the project folder — wherever the tree exists.
          skills: promptSkillsForTurn({
            effectiveCore: usesThinCore ? "thin" : "classic",
            provider: session.provider,
            chatContextRoot: turnChatContextRoot,
            skills: skillConfig?.skills,
          }),
          savedSkillCatalogStatus: effectiveSavedSkillCatalogStatus,
          agents: skillConfig?.agents,
          runtimeCapabilityPrompt,
          connectedAgentTools: skillConfig?.connectedAgentTools,
          mentionedApps: skillConfig?.mentionedApps,
          runtimeBackendKind,
          includeRuntimeCapabilityPromptOnResume: shouldRepeatRuntimeCapabilityPrompt,
          externalEventRegistry: deps.externalEventRegistry,
          sandbox: acq?.sandbox ?? null,
          sandboxProxyToken: acq?.proxyToken,
          sandboxProxyTokens: acq?.proxyTokens,
          ...(projectDriveTurn ? { workspaceIgnore: projectDriveTurn.ignore } : {}),
          timingMarks,
          includeProviderInitSummary: session.provider_session_id === null,
          providerAuthSource: providerAuthSelection?.auth_source,
          filesystemPolicy: initialFilesystemPolicy,
          gitCredential,
          keychain,
          prepareProviderExecution: prepareRootProviderExecution,
          onMessageDelta: (delta) => {
            deps.bus.publishSide(sessionId, {
              type: delta.type,
              payload: {
                type: delta.type,
                sessionId: delta.sessionId,
                messageId: delta.messageId,
                textDelta: delta.textDelta,
              },
            });
          },
          // Fires per provider attempt (a sandbox-recovery rebuild re-enters the
          // loop), so a turn that reached the provider twice says so twice. The
          // provider/model come from the loop, not from this builder, because a
          // Fusion synthesizer escalation can move them after the input is built.
          onProviderExecutionStarted: (execution) => {
            recordSandboxLifecycle("provider_execution_started", turnLifecycle, {
              effective_provider: execution.provider,
              effective_model: execution.model,
              resumed_provider_session: sdkSessionId !== null,
            });
          },
          ...(runtimeServerReplayFence
            ? {
                onProviderRunLaunching: () =>
                  runtimeServerReplayFence.recordProviderRun({ sessionId, turnId: payload.messageId }),
              }
            : {}),
          onCliDiagnostic: (entry) => {
            const persist = deps.store.updateCliRunDiagnostics?.bind(deps.store);
            if (!persist) return;
            void persist(sessionId, entry).catch((err: unknown) => {
              log.warn("cli_run_diagnostics persist failed", {
                session_id: sessionId,
                error: err instanceof Error ? err.message : String(err),
              });
            });
          },
          // The durable budget is server state only: estimate this turn from
          // provider usage deltas and interrupt non-native provider paths when
          // the DB-derived allowance is exhausted. Legacy SESSION_COST_* values
          // remain internal admin alerts and never emit user UI events.
          onUsageDelta:
            session.provider === "cursor" ||
            turnBudgetState ||
            turnSpend.hasCeiling ||
            (sessionCostGuardEnabled && deps.costAggregator)
              ? async (snapshot, signal) => {
                  const estimatedUsd = estimateTurnTokenCostUsd(snapshot.model ?? "", snapshot);
                  turnSpend.recordRootRun(
                    providerAuthSelection?.funding_source === "personal_subscription" ? 0 : estimatedUsd,
                  );
                  requestBudgetPauseIfNeeded();
                  const aggregator = deps.costAggregator;
                  if (sessionCostGuardEnabled && aggregator) {
                    observeAdminCost(sessionId, aggregator.getSessionCostUsd(sessionId) + estimatedUsd);
                  }
                  // Cursor's CLI reports cumulative terminal token estimates.
                  // Checkpoint each accepted snapshot before requesting another
                  // provider event so a worker restart cannot replay paid work
                  // while the entire estimate exists only in process memory.
                  await cursorTurnBudget?.checkpoint(estimatedUsd, signal);
                }
              : undefined,
          ...cursorFusionWorkerHooks,
        } satisfies RunAgentTurnInput;
      };

      const replaceVanishedSandbox = async (): Promise<
        "replaced" | "sandbox_present" | "provider_admitted" | "already_claimed"
      > =>
        replaceVanishedTaskVm({
          pool: deps.pool as PgPool,
          manager: turnLeaseManager,
          runtimeBackendKind,
          checkout: warmLeaseCheckout,
          current: acq,
          sessionId,
          turnId: payload.messageId,
          taskId,
          projectId: taskProjectId,
          userId: taskCreatedBy ?? UNKNOWN_SANDBOX_LEASE_OWNER,
          snapshotId: cfg.sandboxBaseSnapshotId ?? null,
          proxyPublicBaseUrl: cfg.sandboxProxyPublicBaseUrl,
          signal: ac.signal,
          workspaceDir: session.cwd_path,
          provider: session.provider,
          chatContextRoot,
          filesystemPolicy: initialFilesystemPolicy,
          timingMarks,
          usageContext: studioUsageCtx,
          turnUsageContexts: sandboxTurnUsageContext,
          sessionUsageContexts: sandboxLastUsageContext,
          recoveryLifecycle: taskVmRecoveryLifecycle,
          retireScriptedTurn: retireScriptedTurnAfterSandboxVanishProof,
          ...(cursorTurnLifecycle
            ? {
                closeCursorForRecovery: () => cursorTurnLifecycle.closeForRecovery(),
                activateCursorSandbox: (proxyToken: string | undefined, sandboxName: string) =>
                  cursorTurnLifecycle.activateSandbox(proxyToken, sandboxName),
              }
            : {}),
          stopHeartbeat: stopSandboxTimeoutHeartbeat,
          replaceHeartbeat: (heartbeat) => {
            sandboxTimeoutHeartbeat = heartbeat;
            sandboxTimeoutHeartbeatStopped = false;
          },
          onReplacementOwned: (replacement) => {
            warmLeaseCheckout = replacement;
            hasOwnedWarmLease = true;
            acq = replacement.acq;
            pushed = null;
          },
          onReplacementDiscarded: () => {
            warmLeaseCheckout = null;
            acq = null;
          },
          onWorkspaceBridgeUnsafe: () => {
            workspaceBridgeLeaseQuarantineRequired = true;
            workspacePullProhibited = true;
          },
          onWorkspaceAdmitted: (result) => {
            pushed = result;
          },
          onLifecyclePhase: (phase) => {
            warmLeaseLifecyclePhase = phase;
          },
          onHeartbeatError: (error) => log.warn("sandbox recovery timeout heartbeat failed", { error: String(error) }),
          dependencies: {
            admitWorkspace: (input) =>
              admitRecoveredSandboxWorkspace({
                ...input,
                // Keep recovery capability delivery keyed to the same effective
                // core as the original sandbox admission.
                includeSavedSkillCatalog: !capabilitySeedSuppressed && effectiveSavedSkillCatalogStatus === "ready",
                suppressCapabilitySeed: capabilitySeedSuppressed,
              }),
            seedDependencies: deps,
            ...(deps.probeVercelSandboxPresence ? { probePresence: deps.probeVercelSandboxPresence } : {}),
            ...(deps.claimSandboxRecovery ? { claimRecovery: deps.claimSandboxRecovery } : {}),
            ...(deps.seedSandboxCapabilities ? { seedCapabilities: deps.seedSandboxCapabilities } : {}),
          },
        });

      if (!preTurnErr && !ac.signal.aborted && session.provider === "cursor") {
        try {
          const claimed = await cursorTurnBudget?.claimOccurrence();
          if (!claimed) {
            // A safety refusal: the turn may already have incurred provider
            // charges, so we decline to replay it. That is exactly
            // `retry_refused_unsafe` — without it this terminal path bypasses
            // the structured attribution it belongs to.
            const settlement = await settleTurnTerminally(terminalSettlementContext, {
              kind: "unsafe_replay",
              turnId: terminalDeliveryId,
              sessionId,
              taskId,
              message: CURSOR_UNSAFE_REPLAY_MESSAGE,
            });
            if (!settlement.ackSafe) throw new Error("Unsafe-replay terminal bundle is not durable");
            return { kind: "settled" };
          }
        } catch (error) {
          preTurnErr = error instanceof Error ? error : new Error(String(error));
        }
      }

      const retryAdmission = createProviderRetryAdmission<TurnProviderReplyCommit>({
        commitTurnProviderReply: deps.commitTurnProviderReply,
        retryCoordinator: turnRetryCoordinator,
        log,
      });
      providerRetryAdmission = retryAdmission;
      // The project-file mode the provider reply's receipt carries. The receipt
      // fixes it for the whole turn (`mergeWorkspaceSettlementReceiptProgress`
      // refuses a change), so every later receipt of this turn reuses it.
      // Set before the commit lands: every commit that does not land throws
      // before the pull (a held failed-mode commit is flushed or retried in
      // `admitProviderRetryBeforeSettlement`), so the pull never sees a mode
      // that no receipt carries.
      let providerReplySyncMode: "successful" | "failed" | null = null;
      const runTurnAttempt = async () =>
        preTurnErr
          ? {
              streamErr: null,
              sawPersistedFailureEvent: false,
              providerReplyCommitted: false,
              providerSessionDropped: false,
              providerSessionId: null,
              providerModel: null,
              error: preTurnErr,
              usage: null,
              budgetPaused: false,
              settlement: undefined,
              touchedFiles: [],
              turnContextTokens: null,
            }
          : await executeAgentTurn({
              sessionId,
              provider: session.provider,
              personalConnection: buildPersonalConnectionPolicy({
                sharedChat: turnAudience.sharedChat,
                ownerName: turnAudience.ownerName,
                mountedServerKeys: Object.keys(gatedRunnerMcp.mcpServers ?? {}),
                appsServerKey: SOMIC_APPS_MCP_SERVER,
                agentTools: skillConfig?.connectedAgentTools ?? [],
                keychainNames: keychain?.names ?? [],
                githubToken: Boolean(gitCredential),
              }),
              initialSdkSessionId: effectiveProviderSessionId,
              // The Instant Read note still being written keeps the slot before the turn's rows.
              ...(instantReadReservedSeq !== null ? { seqFloor: instantReadReservedSeq } : {}),
              staleProviderSessionId: session.provider_session_id,
              buildTurnInput,
              store: deps.store,
              bus: deps.bus,
              observeEvent: turnOutput.observe,
              ...(deps.commitTurnProviderReply
                ? {
                    commitCompletedAssistantMessages: async (messages, touchedFiles, mode, boundary) => {
                      providerReplySyncMode = mode;
                      const commit = {
                        sessionId,
                        turnId: payload.messageId,
                        // A brief reply reaches the customer only through its
                        // settlement parse; a failed turn's raw text never does.
                        messages: humanBrief && mode === "failed" ? [] : messages,
                        receipt: buildPostProviderWorkspaceReceipt({
                          pullRequired: Boolean(acq) && bridgesWorkspace,
                          pull: null,
                          nullPullStatus: "pending",
                          syncMode: mode,
                          touchedFiles,
                          projectFilesStatus: "pending",
                          projectFiles: null,
                        }),
                        ...(humanBrief ? { settlementHook: humanBrief } : {}),
                      };
                      await retryAdmission.commitProviderReplyAtBoundary(commit, mode, boundary);
                      if (retryAdmission.durableProviderReplyCommitted) {
                        taskVmRecoveryLifecycle.recordDurableReceipt(commit.receipt);
                      }
                    },
                  }
                : {}),
              providerAuthSelection,
              log,
              ...(deps.runAgentTurn ? { run: deps.runAgentTurn } : {}),
              // Only a turn the provider actually received has left the
              // pre-turn window: a Stop caught by the runner's first abort check
              // must still retire the warm lease, or it stays deferred and every
              // later prompt in the chat is refused as busy.
              onProviderRunStarting: () => {
                providerExecutionStarted = true;
              },
              onConnectorCall: connectorCalls.observe,
              onGeneratedVideo: (video) => {
                generatedVideos.push(video);
              },
              onVideoFailure: (failure) => {
                log.error("video generation failed", videoGenerationFailureEventFields(taskId, sessionId, failure));
              },
              onMediaUsage: turnMediaSpend.route,
              onAppActionResult: turnMediaSpend.onAppActionResult,
              providerContinuation: vercelProviderContinuation(runtimeBackendKind, acq?.sandbox, sessionId),
              ...(runtimeBackendKind === "vercel" && deps.pool && warmLeaseCheckout
                ? {
                    sandboxRecovery: {
                      runtime: runtimeBackendKind,
                      authSource: providerAuthSelection?.auth_source ?? null,
                      providerAdmissionState: () =>
                        sandboxProviderAdmissionState(deps.pool as PgPool, {
                          sessionId,
                          turnId: payload.messageId,
                        }),
                      replaceVanished: async () => {
                        try {
                          return await replaceVanishedSandbox();
                        } catch (error) {
                          taskVmRecoveryLifecycle.replacementFailed();
                          throw error;
                        }
                      },
                      onTelemetry: (telemetry) => {
                        log.info("sandbox turn recovery decision", {
                          event: telemetry.event,
                          decision: telemetry.decision,
                          reason: telemetry.reason,
                          recovery_attempt: telemetry.recovery_attempt,
                          runtime: runtimeBackendKind,
                          provider: session.provider,
                        });
                      },
                    },
                  }
                : {}),
              signal: ac.signal,
            });

      // The provider prompt and the turn's first sequence number are fixed here,
      // before the brokered-spend watch starts: a throw here (an Instant Read
      // ledger failure, a failed sequence read) has no `finally` to stop it.
      if (instantReadTurn && preTurnErr) await instantReadTurn.abandon();
      else if (instantReadTurn) {
        const instantRead = await instantReadTurn.settleForProviderPrompt(() => deps.store.latestSeq(sessionId));
        instantReadAssistantMessage = instantRead.note;
        instantReadPending = instantRead.reservedSeq !== null;
        instantReadReservedSeq = instantRead.reservedSeq;
      }

      // Codex reports usage only when its CLI exits; what the host broker
      // recorded for this turn (Vercel sandbox or attached runtime) is the
      // mid-turn signal that bounds it, and backs up every other provider's
      // stream counts. A host-run turn (local/dev only) has no broker. Under a
      // personal-subscription root it is the run_agent children's: their
      // Studio-funded calls ride this turn's broker token.
      const brokeredSpendWatch = watchTurnBrokeredSpend(
        deps.pool,
        turnSpend,
        { sessionId, turnId: payload.messageId },
        {
          boundsChildren: !studioFunded && runAgentHost !== undefined,
          requestPauseIfNeeded: requestChildBudgetPauseIfNeeded,
        },
      );

      // Real upstream spend must be billed even when the turn never produced a
      // tool result for it — a crash, an interruption, or a provider that
      // simply dropped the block. `executeAgentTurn` reaches this worker by
      // throwing too (an aborted signal, a failed store read, a rejected
      // `turn.done`), so the settlement runs from `finally`: on the throw path
      // the broker-observed spend would otherwise stay in Redis and be billed
      // to whichever later turn drains next, or vanish with the ledger TTL.
      let attempt: Awaited<ReturnType<typeof runTurnAttempt>>;
      try {
        attempt = await runTurnAttempt();
      } finally {
        await brokeredSpendWatch?.stop();
        // Outcomes seen before a throw are the failures this exists to expose.
        // The flush is fail-open, so running it first can never mask the error.
        await connectorCalls.flush({ taskId, sessionId, messageId: payload.messageId, provider: session.provider });
        await turnMediaSpend.settleRemaining();
      }

      // The provider iterator settling proves only its SDK command. Drain the
      // backend-owned generation before workspace pull, Codex refresh, outcome
      // persistence, or any globally reusable provider authority can move on.
      if (providerProcessScope.drainPending) {
        if (!(await providerProcessScope.drain())) {
          workspacePullProhibited = true;
          if (warmLeaseCheckout) workspaceBridgeLeaseQuarantineRequired = true;
        }
      }
      // Background children of the turn's chat stop here, before the pull.
      await endChatTurnProcesses();
      const privateFsLifecycle = await reconcilePrivateFsOperationLifecycle({
        error: attempt.error,
      });
      if (privateFsLifecycle) {
        workspaceBridgeLeaseQuarantineRequired = privateFsLifecycle.workspaceBridgeLeaseQuarantineRequired;
        workspacePullProhibited = privateFsLifecycle.workspacePullProhibited;
      }
      await scrubPersonalTranscripts();

      const partialMaterializationContainment = providerAuthMaterializationContainment({
        activeTurnExists: activeProviderAuthTurn !== null,
        errors: [attempt.streamErr, attempt.error],
      });
      if (partialMaterializationContainment) {
        providerAuthCredentialReleaseFailed = true;
        releaseProviderAuthContainment = partialMaterializationContainment.releaseContainment;
        if (warmLeaseCheckout) {
          workspaceBridgeLeaseQuarantineRequired = true;
          workspacePullProhibited = true;
        }
      }
      const contention = resolvePersonalCodexContention({
        selection: providerAuthSelection,
        streamError: attempt.streamErr,
        doneError: attempt.error,
        activeProviderAuthTurn,
        aborted: ac.signal.aborted && !stopped,
        nowMs: now(),
        maxWaitMs: personalCodexContentionMaxWaitMs,
        retryDelayMs: personalCodexContentionRetryDelayMs,
        deferral: job.deferral,
      });
      // A scripted native credential is private provider state and must be
      // retired before any later admission. The test-only Cursor broker is
      // different: its cleanup uses sandbox control-plane commands, so defer
      // only that cleanup until after the ordinary post-exit project pull. The
      // pull remains the sole byte authority; this does not infer why a pull
      // might be incomplete.
      if (activeScriptedTurn) {
        await cleanupScriptedTurn();
      }
      if (contention?.kind === "defer") {
        throw new ProviderAccountContentionDeferredError(contention);
      }

      // Delivery-retry safety asks whether the provider RUN started, not whether
      // the provider was healthy enough to attribute a failure to. Reading the
      // health flag here is what forced Cursor to fake an observation just to
      // keep its retry behaviour (issue #1797).
      const providerFailureClass = classifyProviderFailure(
        attempt.error,
        session.provider,
        attempt.settlement?.providerOperational.runStarted === true,
      );
      await retryAdmission.admitProviderRetryBeforeSettlement({
        error: attempt.error,
        failureClass: providerFailureClass,
        sessionId,
        messageId: payload.messageId,
        failedAttemptIndex: tokenUsageAttemptIndex(job.attempts),
        retractProviderRun: runtimeServerReplayFence
          ? () => runtimeServerReplayFence.retractProviderRun({ sessionId, turnId: payload.messageId })
          : undefined,
      });

      let pulled: WorkspaceBridgeResult | null = null;
      let cursorFakeCrashSourceProbeMessage: string | null = null;
      let cursorFakeCrashSourceProbeFailure: Error | null = null;
      const cursorFakeBrokerForCrashProbe = activeCursorFakeBroker as MaterializedCursorFakeBroker | null;
      if (
        cursorFakeBrokerForCrashProbe?.authorization.mode === "crash_after_file_effect" &&
        acq &&
        initialFilesystemPolicy &&
        (attempt.streamErr || attempt.error)
      ) {
        // Test-only metadata observation: fixed control-plane code checks a
        // regular fixed-name file's size/hash under server-derived authority.
        // It never transfers bytes; the ordinary pull below remains the sole
        // workspace transport while a closed source outcome remains durable.
        try {
          const sourceProbeResult = await acq.sandbox.runCommand(
            "sh",
            ["-c", CURSOR_FAKE_BROKER_CRASH_SOURCE_PROBE_SCRIPT],
            {
              cwd: agentFilesystemPolicyWorkingRoot(initialFilesystemPolicy),
              filesystemPolicy: initialFilesystemPolicy,
              timeoutMs: 5_000,
              trustedControlPlane: "cursor-fake-broker",
            },
          );
          const sourceProbe = inspectCursorFakeBrokerCrashSourceProbe(sourceProbeResult);
          cursorFakeCrashSourceProbeMessage = `Cursor fake-broker crash source ${sourceProbe} before ordinary pull`;
          if (sourceProbe !== "present") {
            cursorFakeCrashSourceProbeFailure = new Error(cursorFakeCrashSourceProbeMessage);
          }
        } catch {
          cursorFakeCrashSourceProbeMessage = "Cursor fake-broker crash source unavailable before ordinary pull";
          cursorFakeCrashSourceProbeFailure = new Error(cursorFakeCrashSourceProbeMessage);
        }
      }
      if (cursorFakeCrashSourceProbeMessage) {
        await appendSyntheticWorkerError(
          sessionId,
          terminalDeliveryId,
          cursorFakeCrashSourceProbeMessage,
          undefined,
          false,
          "cursor-fake-source-probe",
        );
      }
      warmLeaseLifecyclePhase = "settling";
      const appendCursorFakeCrashPullDiagnostic = async (
        input: Parameters<typeof formatCursorFakeBrokerCrashPullDiagnostic>[0],
      ): Promise<void> => {
        if (cursorFakeBrokerForCrashProbe?.authorization.mode !== "crash_after_file_effect") return;
        await appendSyntheticWorkerError(
          sessionId,
          terminalDeliveryId,
          formatCursorFakeBrokerCrashPullDiagnostic(input),
          undefined,
          false,
          "cursor-fake-pull-diagnostic",
        );
      };
      const settlementPool = deps.pool;
      const durableSettlementRequired =
        settlementPool !== undefined &&
        (deps.commitTurnProviderReply !== undefined || deps.markSettlementPending !== undefined) &&
        (attempt.settlement?.productOutcome === "completed" ||
          attempt.providerReplyCommitted ||
          retryAdmission.durableProviderReplyCommitted ||
          attempt.touchedFiles.length > 0);
      const settlementOwed =
        durableSettlementRequired &&
        (retryAdmission.durableProviderReplyCommitted ||
          (await (deps.markSettlementPending ?? markTurnSettlementPending)(settlementPool, {
            sessionId,
            turnId: payload.messageId,
          }).catch((e) => {
            log.warn("settlement pending mark failed", { session_id: sessionId, error: String(e) });
            return false;
          })));
      if (durableSettlementRequired && !settlementOwed) {
        await appendCursorFakeCrashPullDiagnostic({
          completion: "unavailable",
          changed: "not_observed",
          skip: "settlement_mark_refused",
        });
        return { kind: "requeued" };
      }
      // Vercel save window: one save per project at a time. The pending mark
      // above comes first, so a turn that cannot save here still owes the save
      // durably. The wait blocks, except on worker shutdown: then a busy lock (or
      // a lost lock session) leaves the sandbox to settlement recovery. The
      // requeue parks this lease as deferred settlement, which shutdown keeps.
      // A Drive turn takes none: Files follows the Drive row by row
      // (compare-and-set), so the chats of one project settle at once.
      if (lockProjectTreeWindow && !projectDriveTurn) {
        projectTreeSaveLease = await lockProjectTreeWindow(workerShutdownSignal(ac.signal)).catch((error: unknown) => {
          if (!settlementOwed) throw error;
          log.warn("project save window unavailable; settlement recovery saves this turn", {
            task_id: taskId,
            error: String(error),
          });
          return null;
        });
        if (!projectTreeSaveLease) return { kind: "requeued" };
        projectTreeSaveLease.onLost?.(() => {
          projectTreeSaveFence.abort(new Error("Project save lock lost"));
        });
      }
      const settlementPersistence = createPostProviderSettlementPersistence({
        pool: settlementPool,
        owed: settlementOwed,
        sessionId,
        turnId: payload.messageId,
        log,
      });
      // A committed provider reply already fixed this turn's mode. Only a turn
      // that committed none derives it here, and the pull's own receipt below
      // uses the same value, so no receipt of one turn can disagree.
      const workspaceSyncMode =
        providerReplySyncMode ?? (ac.signal.aborted || attempt.streamErr || attempt.error ? "failed" : "successful");
      let workspacePullFailed = Boolean(acq) && bridgesWorkspace && workspacePullProhibited;
      if (acq && bridgesWorkspace && !workspacePullProhibited) {
        const pull = await pullTurnWorkspace({
          sandbox: acq.sandbox,
          cwdPath: session.cwd_path,
          taskId,
          pushed,
          chatContextRoot,
          filesystemPolicy: initialFilesystemPolicy,
          marks: timingMarks,
          log,
          pullWorkspace: deps.pullWorkspace,
          onContextIncomplete: async (err) => {
            workspaceBridgeLeaseQuarantineRequired = true;
            await appendCursorFakeCrashPullDiagnostic({
              completion: "incomplete",
              changed: "not_observed",
              skip: "context_incomplete",
            });
            await recordBridgeDiagnosis(err);
            await settlementPersistence.persistReceipt(
              buildPostProviderWorkspaceReceipt({
                pullRequired: true,
                pull: null,
                nullPullStatus: "failed",
                syncMode: workspaceSyncMode,
                touchedFiles: attempt.touchedFiles,
                projectFilesStatus: "failed",
                projectFiles: null,
              }),
            );
          },
        });
        // On a project VM this pulls only the chat's private context; the project stays on the Drive.
        pulled = pull.pulled;
        if (pull.failed) workspacePullFailed = true;
      }
      const pullAuthority = workspacePullAuthorityFromResult(
        Boolean(acq) && bridgesWorkspace,
        pulled,
        pushed?.deletionBaseline !== undefined,
      );
      // A Drive turn settles into Files from the Drive itself, never from a host
      // copy; its touched set adds the shell edits and goes into the receipt.
      const driveSettlement =
        projectDriveTurn && deps.projectDrive
          ? await prepareDriveTurnSettlement(deps.projectDrive, projectDriveTurn, {
              cwdPath: session.cwd_path,
              toolTouchedFiles: attempt.touchedFiles,
              ...turnOutput.paths(),
              log,
              timingMarks,
              generatedVideos: { sessionId, chatContextRoot, videos: generatedVideos },
            })
          : null;
      // After the shell edits are found, so a path only a shell command wrote
      // still gets its notice; before this turn's own save changes any Files version.
      const driveOverwrites =
        driveSettlement && projectDriveTurn && deps.projectDrive
          ? await readDriveOverwrites(deps.projectDrive, projectDriveTurn, driveSettlement.touchedFiles).catch(
              (error) => {
                log.warn("overwrite check on the project Drive failed", { task_id: taskId, error: String(error) });
                return null;
              },
            )
          : null;
      const turnTouchedFiles =
        driveSettlement?.touchedFiles ??
        mergeTurnTouchedFilesWithWorkspacePull(session.cwd_path, attempt.touchedFiles, pullAuthority);
      const pulledReceipt = await settlementPersistence.persistReceipt(
        buildPostProviderWorkspaceReceipt({
          pullRequired: Boolean(acq) && bridgesWorkspace,
          pull: pulled,
          nullPullStatus: workspacePullFailed ? "failed" : "pending",
          syncMode: workspaceSyncMode,
          touchedFiles: turnTouchedFiles,
          projectFilesStatus: "pending",
          projectFiles: null,
        }),
      );
      if (settlementOwed && !pulledReceipt) return { kind: "requeued" };
      // The save lock's session died during the pull, so a sibling may be saving
      // now. Stop before Files; recovery resumes from the durable pulled receipt.
      if (settlementOwed && projectTreeSaveFence.signal.aborted) return { kind: "requeued" };
      const { streamErr, providerSessionId, providerModel, error: doneErr, usage, budgetPaused } = attempt;
      // Nothing fallible may sit between the durable pulled receipt and the
      // final workspace receipt. A worker loss in this interval must resume
      // project settlement from the exact manifest without replaying provider
      // work; provider-session, usage, budget, auth, lifecycle, and runtime
      // release bookkeeping all happen only after this boundary is durable.
      const syncStartedAt = Date.now();
      // The shared combiner, not a bare join: it separates notices with a blank
      // line the way every other notice site in this pipeline does. Computed
      // once because both a successful and a failed or stopped turn can save
      // pulled files, and both must say which files they saved over.
      // On a project VM nothing of the project is pulled, so the notice comes
      // from the Drive and Files and is published after the settlement on its
      // own (`driveTurnEndNotice`).
      const workspacePullNotice = projectDriveTurn
        ? null
        : combineWorkspaceTurnNotices(
            buildWorkspacePullTruncationNotice(pulled?.truncation, pulled?.skipped ?? {}),
            buildWorkspaceStaleBaseConflictNotice(pulled?.staleBaseConflictPaths),
            buildWorkspaceOverwriteNotice(pulled ?? {}),
          );
      const postProviderSettlement = await executePostProviderSettlement({
        receipt:
          pulledReceipt ??
          buildPostProviderWorkspaceReceipt({
            pullRequired: Boolean(acq) && bridgesWorkspace,
            pull: pulled,
            nullPullStatus: workspacePullFailed ? "failed" : "pending",
            syncMode: workspaceSyncMode,
            touchedFiles: turnTouchedFiles,
            projectFilesStatus: "pending",
            projectFiles: null,
          }),
        persistReceipt: settlementPersistence.persistReceipt,
        settleFailed: driveSettlement
          ? driveSettlement.settleFailed
          : deps.onFailedTurnWorkspaceWrites
            ? () =>
                deps.onFailedTurnWorkspaceWrites?.({
                  session,
                  payload,
                  touchedFiles: turnTouchedFiles,
                  timingMarks,
                  saveFence: projectTreeSaveFence.signal,
                }) ?? Promise.resolve(null)
            : undefined,
        settleSuccessful: driveSettlement
          ? driveSettlement.settleSuccessful
          : deps.onSuccessfulTurn
            ? () =>
                deps.onSuccessfulTurn?.({
                  session,
                  payload,
                  runtimeBackendKind,
                  workspacePullNotice: workspacePullNotice ?? undefined,
                  chatContextRoot,
                  generatedVideos,
                  touchedFiles: turnTouchedFiles,
                  timingMarks,
                  saveFence: projectTreeSaveFence.signal,
                }) ?? Promise.resolve(null)
            : undefined,
        failedTurnNotice: workspacePullNotice,
        saveFence: projectTreeSaveFence.signal,
        publishTurnNotice: (notice) =>
          appendSyntheticAssistantMessage({
            store: deps.store,
            bus: deps.bus,
            sessionId,
            turnId: terminalDeliveryId,
            text: notice,
          }),
      });
      timingMarks.mark(TURN_TIMING_FIELD_NAMES.syncMs, Math.max(0, Date.now() - syncStartedAt));
      // Who saved over whom, then an incomplete mirror: published on its own after the settlement.
      const driveNotice = driveSettlement && driveTurnEndNotice(driveOverwrites, driveSettlement.mirrorNotice());
      if (driveNotice) {
        await appendSyntheticAssistantMessage({
          store: deps.store,
          bus: deps.bus,
          sessionId,
          turnId: terminalDeliveryId,
          text: driveNotice,
        });
      }
      await releaseProjectTreeSaveWindow();
      if (settlementOwed && !postProviderSettlement.durable) return { kind: "requeued" };
      const finalWorkspaceReceipt = postProviderSettlement.receipt;
      warmLeaseDurableReceiptPersisted = postProviderSettlement.durable && finalWorkspaceReceipt !== null;
      if (warmLeaseDurableReceiptPersisted && finalWorkspaceReceipt) {
        taskVmRecoveryLifecycle.recordDurableReceipt(finalWorkspaceReceipt);
      }
      let postTurnErr = postProviderSettlement.postTurnError;
      // The reply committed before pull began, so it is durable either way; this
      // only decides whether a second, generic message is worth adding on top of
      // the settlement notice. `shouldSynthesizeSettlementTurnError` owns that
      // rule and documents which shapes stay silent.
      if (
        shouldSynthesizeSettlementTurnError({
          receipt: finalWorkspaceReceipt,
          postTurnError: postTurnErr,
          streamError: streamErr,
          doneError: doneErr,
          aborted: ac.signal.aborted,
          budgetPaused,
        })
      ) {
        postTurnErr = new Error("Workspace settlement did not complete");
      }
      if (activeCursorFakeBroker) {
        if (cursorFakeBrokerForCrashProbe?.authorization.mode === "crash_after_file_effect") {
          const skipped = pulled?.skipped ?? {};
          const knownSkip = (
            [
              "enumerate_failed",
              "archive_metadata_invalid",
              "archive_unreadable",
              "archive_invalid",
              "transfer_failed",
            ] as const
          ).find((category) => (skipped[category] ?? 0) > 0);
          const skip: Parameters<typeof formatCursorFakeBrokerCrashPullDiagnostic>[0]["skip"] = workspacePullFailed
            ? "pull_failed"
            : !pulled
              ? "pull_unavailable"
              : (knownSkip ??
                (Object.values(skipped).some((count) => count > 0)
                  ? "other"
                  : pulled.completion === "incomplete"
                    ? "selection_incomplete"
                    : "none"));
          await appendCursorFakeCrashPullDiagnostic({
            completion: pulled?.completion ?? "unavailable",
            changed: pulled?.changedPaths.includes("scripted.txt") ? "observed" : "not_observed",
            skip,
          });
        }
        await cleanupScriptedTurn();
      }
      if (!streamErr && !doneErr && currentRuntimeCapabilityPromptDigest !== previousRuntimeCapabilityPromptDigest) {
        await deps.store
          .updateRuntimeCapabilityPromptDigest(sessionId, currentRuntimeCapabilityPromptDigest)
          .catch((error) => {
            log.warn("runtime capability prompt digest update failed", {
              session_id: sessionId,
              error: String(error),
            });
          });
      }
      // A session dropped as too large stays dropped: the next turn starts fresh.
      if (
        providerSessionId &&
        !attempt.providerSessionDropped &&
        (providerSessionId !== session.provider_session_id ||
          providerModel !== providerSessionModelFromOptions(session.provider_options) ||
          providerSessionCoreFromOptions(session.provider_options) !== effectiveCore)
      ) {
        await deps.store.updateProviderSessionId(
          sessionId,
          providerSessionId,
          providerModel ?? undefined,
          effectiveCore,
        );
      }
      // Feed the auto-compaction trigger the context size the provider reported
      // for the root agent's latest request (`context.observed`). Always write,
      // null included: a turn that measured nothing must not leave an older,
      // smaller number looking fresh. Best-effort — without an observation the
      // trigger estimates from the transcript.
      const observedContextTokens = attempt.turnContextTokens ?? null;
      try {
        await deps.store.updateLastContextTokens?.(sessionId, observedContextTokens);
      } catch (error) {
        log.warn("last context tokens update failed", { session_id: sessionId, error: String(error) });
      }
      if (cursorTurnBudget && turnSpend.rootUsd > 0 && !cursorTurnBudget.writeInFlight) {
        // Idempotent final checkpoint covers providers that expose only one
        // terminal estimate and preserves fail-closed settlement semantics.
        await cursorTurnBudget.flush();
      }
      const cursorEstimateRecordError =
        cursorTurnBudget?.error ??
        [...cursorFusionWorkerHooks.childCursorTurnBudgets.values()].map((tracker) => tracker.error).find(Boolean) ??
        null;
      // A user Stop settles `interrupted` whatever the spend-estimate write did.
      // Letting that internal bookkeeping failure through would settle the turn
      // `error` and show the user "Failed" for a stop they asked for — and only
      // on the Cursor route, since no other provider records an estimate.
      // Read at the decision point, never snapshotted earlier: `cursorTurnBudget.flush()`
      // above is awaited, so a Stop pressed while it was pending would be invisible to
      // an earlier read and the estimate error would settle the turn `error` — the exact
      // Cursor-only "Failed" this is here to remove.
      //
      // Deliberately not `isIntentionalAgentTurnInterruption`, which is also true for
      // worker shutdown, task drain and budget pause. Only the user's own Stop may
      // override the terminal status.
      const userStopped = isUserStopAbort(ac.signal);
      if (userStopped && cursorEstimateRecordError) {
        log.warn("cursor spend estimate write failed on a user-stopped turn", {
          session_id: sessionId,
          task_id: taskId,
          error: String(cursorEstimateRecordError),
        });
      }
      const stoppedOutcome = resolveStoppedTurnOutcome({
        isUserStopped: () => isUserStopAbort(ac.signal),
        cursorEstimateRecordError,
        budgetPauseRequested,
        budgetPaused,
        isIntentionalInterruption: (budgetStopped) => isIntentionalAgentTurnInterruption(ac.signal, budgetStopped),
      });
      const estimateRecordError = stoppedOutcome.estimateRecordError;
      const effectiveDoneErr = doneErr ?? estimateRecordError;
      const billableUsage = await recordRootTurnTokenUsage({
        session,
        sessionId,
        turnId: payload.messageId,
        attemptIndex: tokenUsageAttemptIndex(job.attempts),
        usage,
        providerSessionId,
        providerContinuityReset,
        providerModel: providerModel ?? null,
        effectiveCore,
        usageContext: rootUsageCtx,
        costAggregator: deps.costAggregator,
        store: deps.store,
        pool: deps.pool,
        log,
      });
      const scheduledRunUsage = payload.scheduledRunExecutionId
        ? mergeTurnUsageSnapshots(payload.scheduledRunAccumulatedUsage, billableUsage)
        : null;
      // A trial turn that spent today's allowance ends like a finished turn,
      // with a notice of when it refills, and asks nothing. Only the trial's own
      // stop (or the provider's budget stop) is one: a Stop, drain or shutdown
      // that aborted first keeps its meaning. A turn the trial bounds never asks
      // the paid check-in question, however it ended.
      const spendStop = resolveAgentSpendStopPolicy({
        trialCeilingRefillsAt,
        trialCeilingEndsAt,
        stoppedBudget: stoppedOutcome.budgetStopped,
        abortReason: ac.signal.reason,
        budgetPaused,
        interruptedBeforeTrial: stoppedOutcome.interrupted,
      });
      const { trialStopRefillsAt, trialStopEndsAt, budgetStopped, interrupted } = spendStop;
      await retryAdmission.finalizeProviderAuthTurn({
        runtime: deps.providerAuthRuntime,
        activeTurn: activeProviderAuthTurn,
        successful: !attempt.streamErr && !attempt.error,
        streamError: attempt.streamErr,
        turnError: attempt.error,
        processCompletionReceipt: providerProcessScope.receipt,
        onStatePatch: applyProviderAuthFinalizationPatch,
      });

      const turnFailure = Boolean(streamErr || effectiveDoneErr || postTurnErr);
      const operationalFailure = turnFailure;
      const needsWork = false;
      const failed = operationalFailure;
      const providerObservation = providerHealthObservationFor(attempt.settlement);
      // Generic failures retain the existing runaway-guard semantics; only the
      // typed observation above is eligible for the Cursor routing circuit.
      // `settleTurnFailureStreak` below turns these three facts into both the
      // durable counter move and the transcript marker, in one place.
      // A non-present fake-broker crash source is a closed test-only outcome
      // recorded before the ordinary pull. It must win over the provider's
      // generic stream error so the deterministic harness can distinguish a
      // missing sandbox source from an archive/projection failure. It never
      // supplies bytes or changes the production failure ordering.
      const failureMessage = cursorFakeCrashSourceProbeFailure
        ? cursorFakeCrashSourceProbeFailure.message
        : turnFailure
          ? turnFailureMessage(streamErr, effectiveDoneErr, postTurnErr)
          : null;
      const settlementError = failureMessage ?? undefined;
      const terminalStatus: AgentSessionStatus = interrupted ? "interrupted" : failed ? "error" : "idle";
      let timing: TurnTimingMetadata | undefined;
      try {
        timing = timingMarks.toLifecycleMetadata();
      } catch (err) {
        log.warn("turn timing render failed", { session_id: sessionId, error: String(err) });
      }
      const pushOutcome = deriveAgentTurnPushOutcome({
        payload,
        operationalFailure,
        needsWork,
        interrupted,
        queuedContinuation: false,
      });
      // The settlement owner reports whether durable terminal truth exists.
      // When the status write fails, return a requeue disposition directly:
      // the durable provider-reply marker makes redelivery settlement-only,
      // without classifying the write failure as another provider crash.
      const terminalProviderAuthError =
        attempt.streamErr instanceof ProviderSubscriptionTurnError
          ? attempt.streamErr
          : attempt.error instanceof ProviderSubscriptionTurnError
            ? attempt.error
            : effectiveDoneErr instanceof ProviderSubscriptionTurnError
              ? effectiveDoneErr
              : null;
      // This row is the only record of a failure settled in-band, and it shipped
      // carrying prose alone. Without a structured cause the admin classifier
      // falls back to matching that prose, which cannot separate a sandbox
      // stream teardown from an agent that genuinely gave up — both read as a
      // timeout. The crash path already attributes the very same errors, so
      // reuse its classifier rather than leaving this sibling unattributed.
      const terminalSettlement = await settleTurnTerminally(terminalSettlementContext, {
        kind: "live_turn",
        turnId: terminalDeliveryId,
        sessionId,
        taskId,
        status: terminalStatus,
        pushOutcome,
        providerObservation,
        operationalFailure,
        sawPersistedFailureEvent: attempt.sawPersistedFailureEvent,
        failureMessage,
        failureCause: classifyLiveTurnSettlement(streamErr, effectiveDoneErr, postTurnErr),
        interrupted,
        interruptReason: interrupted ? interruptReasonForAbort(ac.signal) : undefined,
        failed,
        needsWork,
        timing,
        usage: billableUsage ?? undefined,
        providerAuthError: terminalProviderAuthError,
        providerAuthSelection,
        budgetStopped,
        ...(trialStopRefillsAt ? { trialStopRefillsAt } : {}),
        ...(trialStopEndsAt ? { trialStopEndsAt } : {}),
        markTurnOutcomeRecorded: (recorded) => {
          turnOutcomeRecorded = recorded;
        },
        markBudgetPauseFinalized: () => {
          budgetPauseFinalized = true;
        },
        requestBudgetDecision: () => requestBudgetDecision(sessionId, taskId),
        activationUserId: agentRunActivationUserId(session.purpose, turnSenderUserId),
        onTurnSettled: deps.onTurnSettled
          ? (pushTransition) =>
              deps.onTurnSettled?.({
                session,
                payload,
                usage: payload.scheduledRunExecutionId ? scheduledRunUsage : (billableUsage ?? null),
                terminalStatus,
                failed,
                pushTransition,
                ...(settlementError ? { error: settlementError } : {}),
              }) ?? Promise.resolve()
          : undefined,
      });
      if (!terminalSettlement.ackSafe) return { kind: "requeued" };
      const terminalSettlementDurable = await settlementPersistence.finish(
        finalWorkspaceReceipt?.stage === "complete" ? "settled" : "settlement_failed",
      );
      if (!terminalSettlementDurable) {
        return { kind: "requeued" };
      }
      warmLeaseDurableTerminalSettlement = true;
      warmLeaseLifecyclePhase = "settled";
      await taskVmRecoveryLifecycle.flushFailure();
      logTurnFinished(log, {
        ids: { taskId, sessionId, userId: turnSenderUserId, teamId: taskTeamId },
        route: { provider: session.provider, model: turnLifecycle.model, status: terminalStatus },
        durationMs: now() - turnStartedAt,
        costUsd: billableUsage?.costUsd,
        outcome: { failed: operationalFailure, streamErr, doneErr: effectiveDoneErr, postTurnErr, failureMessage },
        receipt: finalWorkspaceReceipt,
      });
      if (interrupted) await continueAfterStudioCut(budgetStopped);
      return { kind: "settled" };
    } catch (err) {
      await instantReadTurn?.abandon();
      await releaseProjectTreeSaveWindow();
      // The turn died inside its acquisition window. Name which of the three
      // outcomes it was: a cancelled turn is nobody's incident, while an
      // attempt that could not prove no microVM survives it is a paid resource
      // Studio has lost the handle to. `acquireChatSandbox` records all three
      // as one `sandbox_acquire_failure` counter, which is how the other two
      // words stayed unwritten. A no-op once the window is already settled.
      settleRuntimeAcquisition({ error: err, turnCancelled: ac.signal.aborted });
      if (warmLeaseCheckout && !providerExecutionStarted) {
        await destroyFailedPreTurnWarmLease(err);
      }
      // The project VM is restarting: nothing ran on it, so the turn requeues instead of failing.
      // The refusal may arrive as the Files write boundary's 503 (a turn's attachment copy).
      if (isProjectVmRestartRefusal(err) && !warmLeaseCheckout && !providerExecutionStarted && !ac.signal.aborted) {
        log.info("project VM drain in progress; requeueing", { task_id: taskId, project_id: taskProjectId });
        return { kind: "deferred", mode: "project_lock", delayMs: PROJECT_VM_DRAIN_REQUEUE_DELAY_MS };
      }
      if (err instanceof ProviderAccountContentionDeferredError || err instanceof RetryableTurnFailureError) {
        providerRetryAdmission?.releaseTurnResources();
        throw err;
      }
      if (err instanceof ProviderSubscriptionTurnError && err.releaseBlocked) {
        providerAuthCredentialReleaseFailed = true;
        releaseProviderAuthContainment = err.releaseContainment ?? null;
        providerAuthContainmentIndeterminate = releaseProviderAuthContainment === null;
        if (warmLeaseCheckout) {
          workspaceBridgeLeaseQuarantineRequired = true;
          workspacePullProhibited = true;
        }
      }
      if (budgetPauseFinalized) {
        // Nack so the durable pre-turn budget gate retries only question
        // creation. Never overwrite the completed pause or run the provider.
        log.warn("server decision question failed after pause; retrying through the pre-turn gate", {
          session_id: sessionId,
          decision_kind: "budget_check_in",
          error: String(err),
        });
        throw err;
      }
      if (err instanceof AgentPromptResolutionError) {
        const failedAttemptIndex = tokenUsageAttemptIndex(job.attempts);
        const decision = await turnRetryCoordinator.persistAndAdmit({
          sessionId,
          messageId: payload.messageId,
          failedAttemptIndex,
          failureClass: "prompt_resolution_empty",
        });
        if (decision.allowed) throw new RetryableTurnFailureError(decision.failureClass, err);
        log.warn("prompt delivery retry denied by durable evidence", {
          session_id: sessionId,
          message_id: payload.messageId,
          failed_attempt_index: failedAttemptIndex,
          reason: decision.reason,
        });
      }
      // A pre-run throw (sandbox acquire, prompt resolution, runtime config)
      // never reached the in-turn outcome accounting. Count it once here so the
      // runaway-turn guard bounds a persistent failure (e.g. a Vercel Sandbox
      // outage) instead of nack-looping forever. Delivery-terminal status and
      // error persistence belong to the outer loop, which alone knows whether
      // another automatic delivery remains. We FAIL CLOSED — the turn is never
      // re-run on the host.
      // The exemptions — a replay refusal and a pre-provider route refusal —
      // live with the rest of the crash disposition (`isTurnFailureStreakExempt`).
      if (!turnOutcomeRecorded && !isTurnFailureStreakExempt(err)) {
        const providerAuthTerminalProvider =
          session.provider === "claude" || session.provider === "codex" ? session.provider : null;
        const writesProviderAuthTerminal =
          !providerAuthTerminalFailurePersisted &&
          err instanceof ProviderSubscriptionTurnError &&
          providerAuthTerminalProvider !== null &&
          Boolean(providerAuthSelection);
        // Same contract as the in-turn settlement, and now the same guarantee:
        // this path writes its transcript boundary FIRST and counts only if
        // that write is durable. It used to be allowed to count with no row at
        // all, which is precisely the streak `readAbortedAttemptEvidence` can
        // no longer delimit — the attribution loss #1870 exists to remove,
        // reached through the error path instead of the happy one.
        //
        // The boundary row is `queued`, not `error`: the delivery-terminal
        // decision belongs to the outer loop, which alone knows whether another
        // automatic delivery remains, and it re-queues far more often than it
        // settles. `queued` is what the outer loop then persists on the session,
        // so this row never shows a designer a failure that is about to be
        // retried. The scan reads the marker, never the status, so the row
        // delimits the attempt regardless.
        //
        // A Stop is not a failure. Before the stop settled on its first delivery
        // the redelivery that followed completed and reset the streak; nothing
        // resets it now, so counting the stop here would let three consecutive
        // boot-window Stops trip the runaway guard and archive a healthy session.
        // A personal provider limit records nothing either; it still writes its
        // limit row, unmarked (see `deriveTurnFailureStreakOutcome`).
        const stoppedByUser = isUserStopAbort(ac.signal);
        turnOutcomeRecorded = await settleFailureStreak(
          sessionId,
          {
            interrupted: stoppedByUser,
            personalProviderLimit: isPersonalProviderLimit(err, providerAuthSelection),
            failed: !stoppedByUser,
            needsWork: false,
          },
          {
            stamp: (marker) =>
              writesProviderAuthTerminal && providerAuthTerminalProvider
                ? appendProviderAuthTerminalFailure(
                    sessionId,
                    terminalDeliveryId,
                    providerAuthSelection,
                    err as ProviderSubscriptionTurnError,
                    providerAuthTerminalProvider,
                    marker,
                    `${AGENT_WORKER_TERMINAL_MESSAGE_KEYS.providerAuthLifecycle}:attempt:${job.id}:${job.attempts ?? 0}`,
                  ).then(() => {
                    providerAuthTerminalFailurePersisted = true;
                  })
                : appendTerminalLifecycle(
                    sessionId,
                    terminalDeliveryId,
                    "queued",
                    undefined,
                    undefined,
                    undefined,
                    providerAuthSelection,
                    marker,
                    undefined,
                    `${terminalLifecycleMessageKey("queued")}:attempt:${job.id}:${job.attempts ?? 0}`,
                    // No error row follows while a redelivery remains, so the
                    // marker is this attempt's only cause for the breaker (#1870).
                    classifyAgentTurnFailureError(err),
                  ),
          },
        );
      }
      throw err;
    } finally {
      // Every exit before the provider prompt (refusals, requeues, throws) drops a
      // still-running Instant Read; once the prompt has settled it, this is a no-op.
      await instantReadTurn?.abandon();
      if (instantReadTurn && instantReadTurnsBySession.get(sessionId) === instantReadTurn) {
        instantReadTurnsBySession.delete(sessionId);
      }
      await releaseProjectTreeSaveWindow();
      // A non-warm runtime has no owner after this turn, so stop its heartbeat
      // before release (an in-flight beat would otherwise 4xx on the stopped
      // sandbox). A warm Vercel lease keeps the turn heartbeat until finish()
      // has inspected the durable App Runtime receipt and handed timeout
      // coverage to the bounded two-hour App Runtime keepalive.
      if (
        shouldStopFinalSandboxTimeoutHeartbeat({
          hasOwnedWarmLease,
          heartbeatAlreadyStopped: sandboxTimeoutHeartbeatStopped,
        })
      ) {
        stopSandboxTimeoutHeartbeat();
      }
      await cursorTurnLifecycle?.close().catch(async (err) => {
        if (warmLeaseCheckout) {
          workspaceBridgeLeaseQuarantineRequired = true;
          workspacePullProhibited = true;
        }
        recordCleanupFailure("cursor_credential_revoke");
        log.error("Cursor turn credential revoke failed", { error: formatErrorChain(err) });
      });
      if (activeScriptedTurn || activeCursorFakeBroker) {
        try {
          await cleanupScriptedTurn();
        } catch {
          // The failure already marks a remote workspace lease for destruction.
          recordCleanupFailure("scripted_turn_cleanup");
        }
      }
      if (deps.providerAuthRuntime && activeProviderAuthTurn && !providerAuthFinalized) {
        await providerProcessScope.drain();
        // A turn that threw after the provider ran still scrubs before its login is released.
        await endChatTurnProcesses();
        await scrubPersonalTranscripts();
        if (providerRetryAdmission) {
          await providerRetryAdmission
            .finalizeProviderAuthTurn({
              runtime: deps.providerAuthRuntime,
              activeTurn: activeProviderAuthTurn,
              successful: false,
              streamError: null,
              turnError: null,
              processCompletionReceipt: providerProcessScope.receipt,
              onStatePatch: applyProviderAuthFinalizationPatch,
            })
            .catch(() => undefined);
        } else {
          const authFinalization = await deps.providerAuthRuntime
            .finalize(activeProviderAuthTurn, {
              successful: false,
              processCompletionReceipt: providerProcessScope.receipt,
            })
            .catch((error) => ({
              statusWriteFailed: true as const,
              credentialReleaseFailed: true as const,
              releaseContainment:
                error instanceof ProviderSubscriptionTurnError ? (error.releaseContainment ?? null) : null,
            }));
          applyProviderAuthFinalizationPatch({
            finalized: true,
            ...(authFinalization.statusWriteFailed ? { statusWriteFailed: true } : {}),
            ...(authFinalization.credentialReleaseFailed
              ? {
                  credentialReleaseFailed: true,
                  releaseContainment:
                    "releaseContainment" in authFinalization ? (authFinalization.releaseContainment ?? null) : null,
                }
              : {}),
          });
        }
      }
      if (
        providerAuthCredentialReleaseFailed &&
        isRunnerRuntimeProvider(providerAuthRuntimeKind) &&
        providerAuthRuntimeServerId
      ) {
        try {
          providerAuthRuntimeRetirement = await retireProviderAuthRuntimeWithHeldLocks({
            retire: deps.retirePersistentRuntimeAfterCredentialReleaseFailure,
            serverId: providerAuthRuntimeServerId,
            runtimeLease: runtimeTurnLockLease,
            projectLease: projectTreeTurnLease,
            finalizingSessionId: sessionId,
            releaseContainment: releaseProviderAuthContainment,
          });
          releaseProviderAuthContainment = null;
          providerAuthContainmentIndeterminate = false;
        } catch (err) {
          recordCleanupFailure("provider_auth_runtime_retirement");
          log.error("provider auth runtime retirement failed; retaining runtime ownership", {
            task_id: taskId,
            server_id: providerAuthRuntimeServerId,
            error: String(err),
          });
        }
      }
      // A failed or paused turn skips the normal post-attempt process kill, so
      // final cleanup still has to end anything the provider left behind.
      await endChatTurnProcesses();
      if (warmLeaseCheckout && workspaceBridgeLeaseQuarantineRequired) {
        const quarantineSandbox = warmLeaseCheckout.acq.sandbox;
        const providerAuthDestroyedRelease =
          providerAuthCredentialReleaseFailed && releaseProviderAuthContainment
            ? releaseProviderAuthAfterRuntimeDestroyed
            : undefined;
        const quarantineResult = await turnLeaseManager
          .quarantine(warmLeaseCheckout, {
            // Durable marker: this sandbox's workspace is no longer canonical.
            // A fresh persistent sandbox already carries the Incomplete restore
            // tag; a reused warm sandbox must have its Complete tag demoted
            // before this in-memory owner returns. If the marker cannot be
            // written (sandbox vanished, tag write 404s), the lease manager's
            // unmarked fail-closed destroy remains the backstop.
            markQuarantined: async () => {
              if (quarantineSandbox.workspaceRestoreRequired === true) return;
              if (!quarantineSandbox.markWorkspaceRestoreIncomplete) {
                throw new Error("Workspace-bridge quarantine has no durable restore-state writer");
              }
              await quarantineSandbox.markWorkspaceRestoreIncomplete();
            },
            ...(providerAuthDestroyedRelease ? { onDestroyed: providerAuthDestroyedRelease } : {}),
            destroyImmediately: true,
          })
          .catch((err) => {
            log.error("workspace bridge sandbox quarantine failed", { task_id: taskId, error: String(err) });
            return undefined;
          });
        // A quarantine that did not destroy leaves the microVM alive for the
        // reaper, so the turn's own cleanup has not settled.
        if (quarantineResult?.destroyed !== true) recordCleanupFailure("lease_quarantine_not_destroyed");
        if (quarantineResult?.destroyed === true && providerAuthDestroyedRelease) {
          await providerAuthDestroyedRelease().catch((err) => {
            recordCleanupFailure("provider_auth_containment_release");
            log.error("provider auth containment release failed after sandbox destroy", {
              task_id: taskId,
              error: String(err),
            });
          });
        }
        stopSandboxTimeoutHeartbeat();
      }
      if (acq && scriptedTurnReleaseFailed && !warmLeaseCheckout) {
        const failedScriptedTurnSandbox = acq;
        acq = null;
        await releaseChatSandbox(failedScriptedTurnSandbox, { permanent: true }).catch((err) => {
          recordCleanupFailure("scripted_turn_sandbox_destroy");
          log.error("scripted-turn sandbox destroy failed", { task_id: taskId, error: String(err) });
          recordTeardownFailure({ taskId, error: err instanceof Error ? err.message : String(err) });
        });
      }
      // Runner runtime: kill this turn's `rt_` broker tokens so nothing usable
      // outlives the turn on a persistent project computer.
      if (runtimeProxyTokenIds.length > 0 && deps.runtimeTokenStore) {
        await revokeRuntimeProxyTokens(deps.runtimeTokenStore, runtimeProxyTokenIds).catch((err) => {
          recordCleanupFailure("runtime_proxy_token_revoke");
          log.error("runtime proxy token revoke failed after turn", { task_id: taskId, error: String(err) });
        });
      }
      if (acq) {
        if (warmLeaseCheckout) {
          if (!workspaceBridgeLeaseQuarantineRequired) {
            await finishWarmLeaseTimeoutHandoff({
              checkout: warmLeaseCheckout,
              leaseManager: turnLeaseManager,
              parkingFacts: buildWorkerWarmLeaseParkingFacts({
                phase: warmLeaseLifecyclePhase,
                durableReceiptPersisted: warmLeaseDurableReceiptPersisted,
                durableTerminalSettlement: warmLeaseDurableTerminalSettlement,
                providerProcessGeneration: providerProcessScope.generation,
                providerProcessReceipt: providerProcessScope.receipt,
                providerAuthTurnPresent: activeProviderAuthTurn !== null,
                providerAuthFinalized,
                providerAuthCredentialReleaseFailed,
                providerAuthContainmentIndeterminate,
                providerAuthReleaseRetained: releaseProviderAuthContainment !== null,
              }),
              stopHeartbeat: stopSandboxTimeoutHeartbeat,
              onFinishError: (error) => {
                recordCleanupFailure("warm_lease_finish");
                log.warn("sandbox lease finish failed after turn", { task_id: taskId, error: String(error) });
              },
              onQuarantineError: (error) => {
                recordCleanupFailure("warm_lease_finish_quarantine");
                log.error("sandbox lease finish quarantine failed; using stopped fallback", {
                  task_id: taskId,
                  error: String(error),
                });
              },
            });
          }
        } else {
          // A non-warm Vercel owner cannot safely snapshot task-private personal
          // auth for later generic resume. Attested process emptiness permits
          // workspace settlement and authority release, but the VM still retires
          // permanently unless the warm lease owns the same-task reuse fence.
          const permanent = providerAuthRuntimeKind === "vercel" && personalProviderAuthMaterialized;
          await releaseChatSandbox(acq, { permanent }).catch((err) => {
            // recordTeardownFailure() itself logs (see sandbox/metrics.ts) —
            // an extra log.warn() here previously double-logged every failure.
            recordCleanupFailure("sandbox_release");
            recordTeardownFailure({ taskId, error: err instanceof Error ? err.message : String(err) });
          });
        }
      }
      // A successful warm finish adopts the bounded App Runtime keepalive. Every
      // teardown path stops the turn heartbeat after the quarantine attempt.
      if (
        shouldStopFinalSandboxTimeoutHeartbeat({
          hasOwnedWarmLease,
          heartbeatAlreadyStopped: sandboxTimeoutHeartbeatStopped,
        })
      ) {
        stopSandboxTimeoutHeartbeat();
      }
      activeAbortControllers.delete(ac);
      providerRetryAdmission?.releaseTurnResources();
      if (providerAuthCredentialReleaseFailed && providerAuthRuntimeKind === "host" && releaseProviderAuthContainment) {
        hostProviderAuthContainment.retain({
          releaseContainment: releaseProviderAuthContainment,
          runtimeTurnLockLease,
        });
        releaseProviderAuthContainment = null;
        runtimeTurnLockLease = null;
      }
      const retainRuntimeTurnFence = shouldRetainProviderAuthRuntimeFence({
        credentialReleaseFailed: providerAuthCredentialReleaseFailed,
        containmentIndeterminate: providerAuthContainmentIndeterminate,
        runtimeKind: providerAuthRuntimeKind,
        persistentRuntimeRetirementOwned: providerAuthRuntimeRetirement !== "none",
        releaseContainmentRetained: releaseProviderAuthContainment !== null,
      });
      if (!retainRuntimeTurnFence) await runtimeTurnLockLease?.release();
      // The project-tree fence carries no credential-retention subtlety — it is
      // a plain per-project mutex — so it always releases at turn end.
      await projectTreeTurnLease?.release();
      projectTreeTurnLease = null;
      unregisterProviderAccountInterrupt?.();
      resolveProviderAccountSettled();
      // The turn's runtime cleanup has finished. This positive fact is earned
      // only when every swallowed failure named itself in `cleanupFailures`:
      recordSandboxLifecycle(terminalCleanupOutcome(cleanupFailures), turnLifecycle, {
        cleanup_failures: cleanupFailures.length > 0 ? cleanupFailures.join(",") : null,
        runtime_fence_retained: retainRuntimeTurnFence,
        provider_auth_runtime_retirement:
          providerAuthRuntimeRetirement === "none" ? null : providerAuthRuntimeRetirement,
        lease_quarantine_required: workspaceBridgeLeaseQuarantineRequired,
      });
    }
  }

  const applyTurnDisposition = createAgentTurnDispositionHandler({
    queue: deps.queue,
    pollMs,
    maxDeliveryAttempts,
    isStopped: () => stopped,
    idleWaitSignal: () => idleWaitAbortController.signal,
    sleep,
    log,
    onProcessed: () => {
      processed++;
    },
    transitionQueued: (payload) =>
      transitionTurnNonterminally(terminalSettlementContext, {
        sessionId: payload.sessionId,
        taskId: payload.taskId,
        status: "queued",
        onlyIfInFlight: true,
      }),
    appendQueuedLifecycle: (sessionId, turnId) => appendTerminalLifecycle(sessionId, turnId, "queued"),
    syncQueuedTaskStatus: (taskId) =>
      deps.syncTaskStatus?.({ taskId, sessionStatus: "queued" }).then(() => undefined) ?? Promise.resolve(),
    settleContentionCancel: (payload) =>
      settleTurnTerminally(terminalSettlementContext, {
        kind: "contention_cancel",
        sessionId: payload.sessionId,
        taskId: payload.taskId,
        turnId: payload.messageId,
      }).then((settlement) => {
        if (!settlement.ackSafe) throw new Error("Contention cancellation terminal bundle is not durable");
      }),
    settleContentionQueueFailure: (payload, error) =>
      settleTurnTerminally(terminalSettlementContext, {
        kind: "contention_queue_failure",
        sessionId: payload.sessionId,
        taskId: payload.taskId,
        turnId: payload.messageId,
        message: "Studio could not safely queue this busy personal Codex account. Send the message again.",
        providerError: error.providerError,
      }).then((settlement) => {
        if (!settlement.ackSafe) throw new Error("Contention failure terminal bundle is not durable");
      }),
    recordReplayRefusal: recordReplayRefusalBesideBridgeDiagnosis,
    settleFinalDelivery: (job, error) =>
      settleFinalDelivery(settledTurnLeaseDeps, job, { kind: "delivery_crash", error }).then(
        (settlement) => settlement.ackSafe,
        (settlementError) => {
          log.error("failed to settle final agent delivery", {
            job_id: job.id,
            error: String(settlementError),
          });
          return false;
        },
      ),
    restoreQueued: async (sessionId, taskId, jobId) => {
      const result = await transitionTurnNonterminally(terminalSettlementContext, {
        sessionId,
        taskId,
        status: "queued",
        onlyIfInFlight: true,
      }).catch((error) =>
        log.warn("failed to restore queued status before agent delivery retry", {
          job_id: jobId,
          error: String(error),
        }),
      );
      if (result?.flipped && !deps.store.finalizeWithTask) {
        await deps.syncTaskStatus?.({ taskId, sessionStatus: "queued" }).catch(() => undefined);
      }
    },
  });
  async function loop(): Promise<void> {
    while (!stopped) {
      let dequeueFailed = false;
      const blockingDequeue = deps.queue.dequeueBlocking?.bind(deps.queue);
      const job = await (blockingDequeue
        ? blockingDequeue({ signal: idleWaitAbortController.signal })
        : deps.queue.dequeue()
      ).catch((err: unknown) => {
        dequeueFailed = true;
        log.warn("agent-worker dequeue failed", { error: String(err) });
        return null;
      });
      if (!job) {
        if (dequeueFailed || !blockingDequeue) {
          await sleep(pollMs, idleWaitAbortController.signal);
        }
        continue;
      }
      // Shutdown can begin while this loop is inside the claim. A stopping
      // worker must not start that turn: hand it back, uncharged, for the next
      // worker. A failed hand-back leaves the claim for startup recovery.
      if (stopped) {
        await deps.queue.defer(job.id, job.claim_token).catch((error: unknown) => {
          log.warn("agent-worker could not hand back a job claimed during shutdown", {
            job_id: job.id,
            error: String(error),
          });
        });
        continue;
      }
      const kind = (job.payload as { kind?: string }).kind;
      if (kind !== AGENT_TURN_JOB_TYPE) {
        if (unknownJobStrategy === "nack") {
          // Coexistence mode: re-enqueue so the v1 worker (or whoever) can pick it up.
          await deps.queue.nack(job.id).catch(() => undefined);
        } else {
          log.warn("agent-worker dropping non-agent job in v2-only mode", { job_id: job.id, kind });
          await deps.queue.ack(job.id).catch(() => undefined);
        }
        continue;
      }
      // Another live worker (the draining one, during a release) may still run
      // this job. Fail closed: a job we cannot prove ours goes back, delayed.
      const owned = await deps.jobOwnership.hold(job.id).catch((error: unknown) => {
        log.warn("agent-worker could not take the job ownership lock", { job_id: job.id, error: String(error) });
        return false;
      });
      if (!owned) {
        log.info("agent-worker handing back a job another worker still runs", { job_id: job.id });
        await deps.queue
          .defer(job.id, job.claim_token, { delayMs: JOB_OWNED_ELSEWHERE_DEFER_MS })
          .catch((error: unknown) => {
            log.warn("agent-worker could not hand back a job owned elsewhere", {
              job_id: job.id,
              error: String(error),
            });
          });
        continue;
      }
      let resolveTurnSettled!: () => void;
      const turnSettled = new Promise<void>((resolve) => {
        resolveTurnSettled = resolve;
      });
      const payload = job.payload as unknown as AgentTurnJobPayload;
      const ac = new AbortController();
      let unregisterTaskTurn: (() => void) | null = null;
      try {
        if (deps.interruptRegistry) {
          const registration = deps.interruptRegistry.registerTaskTurn(
            payload.taskId,
            payload.sessionId,
            ac,
            turnSettled,
            { waitForStoppedTurn: payload.acceptedAtStopGeneration !== undefined },
          );
          if (!registration) {
            await applyTurnDisposition(
              { kind: "no_durable_state", reason: "registry_refused" },
              { job, payload, abortController: ac },
            ).catch(() => undefined);
            processed++;
            continue;
          }
          unregisterTaskTurn = registration;
          void turnSettled.then(registration);
        }
        const disposition = await runOne(payload, job, ac);
        await applyTurnDisposition(disposition, { job, payload, abortController: ac }).catch(() => undefined);
        processed++;
      } catch (error) {
        const disposition: TurnDisposition =
          error instanceof ProviderAccountContentionDeferredError
            ? { kind: "deferred", mode: "personal_codex", error }
            : error instanceof TaskTurnAdmissionDrainingError
              ? { kind: "deferred", mode: "task_drain" }
              : error instanceof SessionStopUnwindingError
                ? { kind: "deferred", mode: "stop_unwind" }
                : await settleUserStoppedTurnCrash(settledTurnLeaseDeps, payload, ac.signal, error);
        await applyTurnDisposition(disposition, { job, payload, abortController: ac }).catch(() => undefined);
      } finally {
        unregisterTaskTurn?.();
        resolveTurnSettled();
        await deps.jobOwnership.release(job.id).catch((error: unknown) => {
          log.warn("agent-worker could not release the job ownership lock", { job_id: job.id, error: String(error) });
        });
      }
    }
  }

  function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const timer = setTimeout(done, ms);
      const onAbort = () => done();
      function done(): void {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  return {
    start() {
      if (loopPromises.length > 0) return;
      stopped = false;
      idleWaitAbortController = new AbortController();
      // Spawn `concurrency` independent consumer loops. Each one runs
      // dequeue → runOne → ack/nack on its own; the QueueManager's
      // active_set (SADD on dequeue) + hasCapacity() bound total in-flight
      // jobs to global_max_active, so the loops self-limit without any
      // cross-loop coordination here.
      log.info("agent-worker starting consumer loops", { concurrency });
      loopPromises = Array.from({ length: concurrency }, () => loop());
    },
    rearmProjectVmIdleTimers() {
      return projectVmLeases.rearmRunning();
    },
    finishInFlightTurns(graceMs) {
      stopped = true;
      idleWaitAbortController.abort();
      return awaitAgentWorkerDrain(loopPromises, graceMs);
    },
    async stop(options) {
      stopped = true;
      idleWaitAbortController.abort();
      const drainTimeoutMs = options?.drainTimeoutMs ?? 8000;
      let drainTimedOut = false;

      // Interrupt every in-flight turn so loop.ts's abort path runs per turn:
      // setStatus("interrupted") + clean unregister. Without this the turns
      // keep streaming until docker SIGKILLs us, the rows stay `running`, and
      // the next worker boot has to recover them via orphan-session-recovery.
      // Aborting here is the cheaper path.
      if (activeAbortControllers.size > 0) {
        log.info("aborting in-flight turns for graceful shutdown", { count: activeAbortControllers.size });
        for (const ac of activeAbortControllers) {
          try {
            abortAgentTurn(ac, AGENT_TURN_ABORT_REASONS.WorkerShutdown);
          } catch {
            // AbortController.abort() never throws in modern runtimes,
            // but the platform doesn't guarantee it — swallow defensively.
          }
        }
      }

      if (loopPromises.length > 0) {
        // Await ALL consumer loops, not just one — each must observe `stopped`
        // and finish its current turn for the drain to be complete.
        const winner = await awaitAgentWorkerDrain(loopPromises, drainTimeoutMs);
        if (winner === "timeout") {
          drainTimedOut = true;
          log.warn("agent-worker drain timed out; leaving loops in-flight", { drain_timeout_ms: drainTimeoutMs });
        }
        loopPromises = [];
      }
      await sandboxLeaseManager.shutdown(
        drainTimedOut ? { unsettledLeaseDisposition: WARM_LEASE_SHUTDOWN_DISPOSITIONS.Destroy } : undefined,
      );
      // A shared project VM is only detached here; sleep or the reaper destroys it under its lock.
      await projectVmLeases.shutdown();
      await hostProviderAuthContainment.recover();
    },
    get processed() {
      return processed;
    },
    get inFlightTurns() {
      return activeAbortControllers.size;
    },
  };
}

async function persistQueuedUserMessage(
  payload: AgentTurnJobPayload,
  session: AgentSession,
  store: AgentSessionStore,
  bus: ChatEventBus,
  /** The team this turn answers to (its admitted payer); recorded on the message like any turn's. */
  payerTeamId: string | null,
): Promise<{
  text: string;
  attachments: PromptAttachment[];
  videoContext: VideoSelectionContext | null;
  artifactContext: ArtifactContext | null;
} | null> {
  const text = payload.queuedUserMessage ?? "";
  const queuedAttachments = payload.queuedUserAttachments ?? [];
  if (!text && queuedAttachments.length === 0) return null;

  const loaded = await store.loadMessages(payload.sessionId);
  const existing = loaded.find((message) => message.id === payload.messageId);
  // A project-chat post queued behind this chat's last turn: its labeled note is
  // written now, once per turn id, and the agent reads the text with its origin.
  const agentPost = parseQueuedAgentPost(payload.queuedAgentPost, payload.messageId);
  if (existing?.content.type === "message" && existing.content.role === "user") {
    return {
      text: agentPost ? agentPostPromptText(agentPost, existing.content.text) : existing.content.text,
      attachments: extractPromptAttachments(existing.content),
      videoContext: extractPromptVideoContext(existing.content),
      artifactContext: extractPromptArtifactContext(existing.content),
    };
  }
  if (!payload.queuedUserAuthor) {
    throw new Error("queued user author is missing");
  }
  const skills =
    payload.queuedUserSkills && payload.queuedUserSkills.length > 0 ? { skills: payload.queuedUserSkills } : {};
  const apps = payload.queuedUserApps && payload.queuedUserApps.length > 0 ? { apps: payload.queuedUserApps } : {};
  const attachments =
    payload.queuedUserAttachments && payload.queuedUserAttachments.length > 0 ? { attachments: queuedAttachments } : {};
  const videoContext = payload.queuedVideoContext ? { videoContext: payload.queuedVideoContext } : {};
  const artifactContext = payload.queuedArtifactContext
    ? { [ARTIFACT_CONTEXT_MESSAGE_FIELD]: payload.queuedArtifactContext }
    : {};
  const studioMediaPolicy = parseStudioMediaPolicy(payload.studioMediaPolicy);
  // Queue payloads are process-boundary data. Parse the complete server-owned
  // receipt before persistence so a malformed delayed follow-up cannot forge
  // requested/effective route provenance.
  const parsedExecutionContext = parseAgentMessageExecutionContext({
    [AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD]: {
      provider: session.provider,
      [AGENT_MESSAGE_ACCEPTED_RESPONSE_QUEUED_FIELD]: true,
      ...(payload.requestedProvider ? { [AGENT_MESSAGE_REQUESTED_PROVIDER_FIELD]: payload.requestedProvider } : {}),
      ...(payload.requestedModel ? { [AGENT_MESSAGE_REQUESTED_MODEL_FIELD]: payload.requestedModel } : {}),
      ...(payload.routingReason ? { [AGENT_MESSAGE_ROUTING_REASON_FIELD]: payload.routingReason } : {}),
      ...(payload.routeDecision ? { [AGENT_MESSAGE_ROUTE_DECISION_FIELD]: payload.routeDecision } : {}),
      ...(studioMediaPolicy ? { studioMediaPolicy } : {}),
      ...admittedPayerTeam(payerTeamId),
      ...(payload.model ? { model: payload.model } : {}),
      ...(payload.imageModel ? { imageModel: payload.imageModel } : {}),
      ...(payload.videoModel ? { videoModel: payload.videoModel } : {}),
      ...(payload.reasoningEffort ? { reasoningEffort: payload.reasoningEffort } : {}),
    },
  });
  if (!parsedExecutionContext) throw new Error("queued execution context is missing");
  assertQueuedExecutionRouteReceipt(payload, session, parsedExecutionContext);
  // Structural validity is not provenance: bind the decision to this job before
  // it becomes the receipt the pre-provider revalidation is cut against.
  const parsedRouteDecision = parseStoredRouteDecision(parsedExecutionContext[AGENT_MESSAGE_ROUTE_DECISION_FIELD]);
  if (parsedRouteDecision) {
    assertQueuedRouteDecisionBinding(parsedRouteDecision, {
      sessionProvider: session.provider,
      effectiveModel: payload.model ?? session.requested_model ?? null,
      requestedProvider: payload.requestedProvider,
      requestedModel: payload.requestedModel,
    });
  }
  const executionContext = {
    [AGENT_MESSAGE_EXECUTION_CONTEXT_FIELD]: parsedExecutionContext,
  };

  const envelope = {
    id: payload.messageId,
    session_id: payload.sessionId,
    seq: (await store.latestSeq(payload.sessionId)) + 1,
    role: "user" as const,
    message_type: "message" as const,
    content: {
      type: "message" as const,
      role: "user" as const,
      text,
      author: payload.queuedUserAuthor,
      ...(payload.projectChatDeliveryDepth !== undefined
        ? { projectChatDeliveryDepth: payload.projectChatDeliveryDepth }
        : {}),
      ...(isAgentInterruptReason(payload.continuation) ? { continuation: payload.continuation } : {}),
      ...skills,
      ...apps,
      ...attachments,
      ...executionContext,
      ...videoContext,
      ...artifactContext,
    },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
  if (
    agentPost &&
    !loaded.some(
      (message) =>
        message.content.type === "message" &&
        message.content.role === "assistant" &&
        message.content.agentPost?.destinationTurnId === payload.messageId,
    )
  ) {
    const note: AgentEventEnvelope = {
      id: randomUUID(),
      session_id: payload.sessionId,
      seq: envelope.seq,
      role: "assistant",
      message_type: "message",
      content: { type: "message", role: "assistant", text, agentPost },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    };
    await store.appendMessage(note);
    bus.publish(note);
    envelope.seq += 1;
  }
  await store.appendMessage(envelope);
  bus.publish(envelope);
  // The open chat last heard the turn ahead settle. Say this one is waiting, as the API does for
  // a message it persists itself; otherwise the chat reads that turn's "Paused" or "Finished"
  // until the provider starts, minutes on a cold sandbox (#4196).
  await publishQueuedLifecycle({ store, bus, sessionId: payload.sessionId, afterSeq: envelope.seq });
  return {
    text: agentPost ? agentPostPromptText(agentPost, text) : text,
    attachments: queuedAttachments,
    videoContext: payload.queuedVideoContext ?? null,
    artifactContext: payload.queuedArtifactContext ?? null,
  };
}

async function defaultResolveRuntimeConfig(
  input: AgentRuntimeConfigInput & {
    pool?: PgPool;
    availableSavedSkillCatalogMaterializer?: typeof materializeAvailableRuntimeManualSkills;
  },
): Promise<AgentRuntimeCapabilityConfig> {
  // Start the independent skill lookup immediately, but await it at its old
  // boundary below so app-gate and capability-config side effects retain their
  // established ordering and agent-tool errors still take precedence.
  const skillStatePromise = input.pool
    ? resolveTaskRuntimeSkillState(input.pool, input.payload.taskId, input.payload.messageId, input.session.id)
    : null;
  void skillStatePromise?.catch(() => undefined);
  const turnContext = input.pool
    ? await resolveAgentTurnContext(input.pool, {
        taskId: input.payload.taskId,
        messageId: input.payload.messageId ?? null,
      })
    : { authorId: null, mentionedApps: [] };
  const agentToolState = input.pool
    ? await resolveTaskRuntimeAgentToolState(input.pool, input.payload.taskId, input.payload.messageId, {
        localToolServerKeys: { [FIGMA_TOOL_SLUG]: FIGMA_TOOL_MCP_SERVER },
        actingUserId: turnContext.authorId,
        // Personal ("user") bindings and private apps need the fail-closed turn author too.
        personalAuthorId: input.personalAuthorId,
      })
    : {
        descriptors: [],
        bindings: [],
        localToolBindings: [],
        workspaceCapabilities: [],
        connectedTools: [],
      };
  try {
    await writeWorkspaceAppsGate(
      input.session.cwd_path,
      agentToolState.workspaceCapabilities,
      new Date(),
      input.chatContextRoot,
    );
  } catch (err) {
    log.warn("workspace app gate write failed", {
      session_id: input.session.id,
      task_id: input.payload.taskId,
      error: String(err),
    });
  }
  const taskProjectId = input.pool
    ? ((
        await input.pool.query<{ project_id: string | null }>(`SELECT project_id FROM tasks WHERE id = $1`, [
          input.payload.taskId,
        ])
      ).rows[0]?.project_id ?? null)
    : null;
  const memoryBroker = input.pool
    ? await resolveMemoryBrokerCapability(input.pool, {
        sessionId: input.session.id,
        taskId: input.payload.taskId,
        messageId: input.payload.messageId,
        secret: process.env.SOMIC_MEMORY_CAPABILITY_SECRET,
        proxyBaseUrl: process.env.SANDBOX_PROXY_PUBLIC_BASE_URL,
      })
    : null;
  const transferAction = input.pool
    ? await resolveTransferAction(input.pool, {
        sessionId: input.session.id,
        taskId: input.payload.taskId,
        messageId: input.payload.messageId,
        secret: process.env.SOMIC_MEMORY_CAPABILITY_SECRET,
        proxyBaseUrl: process.env.SANDBOX_PROXY_PUBLIC_BASE_URL,
      })
    : null;
  const { config, runtimeEnv } = await loadImageAwareRuntimeCapabilityConfig({
    session: input.session,
    taskId: input.payload.taskId,
    messageId: input.payload.messageId,
    projectId: taskProjectId,
    projectOnDrive: input.projectOnDrive,
    projectFilesTreeMode: input.projectFilesTreeMode,
    imageModel: input.payload.imageModel,
    videoModel: input.payload.videoModel,
    videoContext: input.videoContext ?? null,
    videoStudioEnabled: input.videoStudioEnabled === true,
    runtimeCapabilityPrompt: combineRuntimeCapabilityPrompts(
      input.runtimeCapabilityPrompt ?? "",
      transferAction?.externalContextPrompt ?? "",
    ),
    cursorImagegenAvailable: input.cursorImagegenAvailable,
    runtimeBackendKind: input.runtimeBackendKind,
    memoryBroker,
    transferBroker: transferAction?.broker ?? null,
  });
  if (!input.pool || !skillStatePromise) return config;
  const configWithSkills = await deliverRuntimeSkills({
    pool: input.pool,
    baseConfig: config,
    cwdPath: input.session.cwd_path,
    taskId: input.payload.taskId,
    sessionId: input.session.id,
    messageId: input.payload.messageId,
    chatContextRoot: input.chatContextRoot,
    skillState: await skillStatePromise,
    logger: log,
    ...(input.availableSavedSkillCatalogMaterializer
      ? { availableSavedSkillCatalogMaterializer: input.availableSavedSkillCatalogMaterializer }
      : {}),
  });
  await recordResolvedMcpBindingsForTurn(input.pool, {
    taskId: input.payload.taskId,
    sessionId: input.session.id,
    messageId: input.payload.messageId,
    provider: input.session.provider,
    bindings: [...agentToolState.bindings, ...agentToolState.localToolBindings],
  });
  const configWithProjectFigma = await attachProjectFigmaToolForTask(
    input.pool,
    { taskId: input.payload.taskId, sessionId: input.session.id, messageId: input.payload.messageId },
    configWithSkills,
    {
      workerRoot: process.cwd(),
      env: runtimeEnv,
      bindings: agentToolState.localToolBindings,
    },
  );
  // Per-descriptor resilience: a single misconfigured installed tool is skipped
  // (and logged) rather than silently dropping every user MCP server, which is
  // what the previous catch-the-whole-merge did.
  return {
    ...mergeRuntimeMcpConfig(configWithProjectFigma, agentToolState.descriptors, {
      onInvalid: (serverKey, err) =>
        log.warn("skipping invalid runtime MCP descriptor", {
          session_id: input.session.id,
          task_id: input.payload.taskId,
          server_key: serverKey,
          error: err.message,
        }),
    }),
    connectedAgentTools: agentToolState.connectedTools,
    maskValues: agentToolState.maskValues,
    mentionedApps: turnContext.mentionedApps,
  };
}
