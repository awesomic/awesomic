import { loadAdConversionsConfig } from "@/ad-conversions/senders.ts";
import type { TrendsSubmitToolRuntime } from "@/agent/capabilities/trends-submit-tool.ts";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { defaultAgentDevServerManager } from "@/agent/dev-server.ts";
import type { AgentInterruptRegistry } from "@/agent/interrupts.ts";
import type { AgentQuestionRuntime } from "@/agent/questions.ts";
import { publishAgentStop } from "@/agent/remote-stop.ts";
import type { RunAgentCaller } from "@/agent/run-agent/cross-worker.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import { isUnderSitesBaseDomain } from "@/api/lib/site-domain-helpers.ts";
import { createAgentTaskSessionHandler } from "@/api/routes/agent-task-session.ts";
import type { ChatCoreDeps } from "@/api/routes/chat-core-routes.ts";
import type { SandboxToolBrokerRouteDeps } from "@/api/sandbox-tool-broker-routes.ts";
import { createRedisIdempotencyLock } from "@/audio/redis-idempotency-lock.ts";
import type { BillingComposition } from "@/billing/composition.ts";
import { createMarketplaceRevenueCache } from "@/billing/marketplace-revenue-cache.ts";
import { createBillingRouteEntries } from "@/billing/route-entries.ts";
import { createTeamPlanRequestRouteEntries } from "@/billing/team-plan-request-route-entries.ts";
import { createTeamPlansRouteEntries } from "@/billing/team-plans-route-entries.ts";
import { loadProjectsConfig } from "@/config/projects-config.ts";
import { isConnectPublicPath } from "@/connect/public-paths.ts";
import type { PgPool } from "@/db/pool.ts";
import { createEmailSenderFromEnv } from "@/email/email-sender.ts";
import type { EventBus } from "@/events/event-bus.ts";
import type { EventStore } from "@/events/event-store.ts";
import { PROJECT_CHATS_CHANGED_EVENT_TYPE, publishProjectEvent } from "@/events/project-event-bus.ts";
import { createChatRemovalNotifier } from "@/events/user-event-bus.ts";
import { loadGalleryPublishConfig } from "@/gallery-publish/config.ts";
import type { ProviderAuthHostLease } from "@/integrations/claude-subscription-validation.ts";
import { resolveOptionalEmbedConfig } from "@/lib/embeddings.ts";
import { createServerMarketplace } from "@/marketplace/composition.ts";
import { loadMarketplaceConfig } from "@/marketplace/config.ts";
import { createMarketplaceRevenueClient } from "@/marketplace/revenue-client.ts";
import { loadOpenAiAdsConfig } from "@/openai-ads/config.ts";
import { MAX_ACTIVE_UPLOADS_PER_USER, UPLOAD_CHUNK_BYTES } from "@/project-files/upload-chunks.ts";
import type { ProjectRuntimeMove } from "@/projects/project-runtime-move.ts";
import type { QueueManager } from "@/queue/queue-manager.ts";
import type { DurableSessionBudgetGuard } from "@/queue/session-cost-guard.ts";
import type { RuntimeRunnerTunnelBroker } from "@/runtime/runner-tunnel.ts";
import { createRuntimeLlmUsageRecorder } from "@/runtime/runtime-llm-usage-recorder.ts";
import { beginRouteInFlight, recordRouteTiming } from "@/runtime/runtime-metrics.ts";
import { RuntimeTokenCache } from "@/runtime/runtime-token-cache.ts";
import type { RuntimeTokenAudience } from "@/runtime/runtime-wire.ts";
import { createVercelAppDomainStore } from "@/runtime/vercel-app-domain-store.ts";
import { inspectAppRuntimeReceipt } from "@/sandbox/backends/vercel.ts";
import type {
  CloudRunnerProjectRunnersRetirer,
  CloudRunnerServerRetirer,
} from "@/sandbox/cloud-runner/runner-lane-composition.ts";
import type { RunnerRpcTransport } from "@/sandbox/digitalocean/runner-rpc.ts";
import type { CursorJwtIssuer } from "@/sandbox/proxy/cursor-issuer.ts";
import { type CursorIssuerLifecycleQuery, createCursorProxyDeps } from "@/sandbox/proxy/cursor-proxy-deps.ts";
import {
  DEFAULT_PROXY_RATE_LIMIT,
  type ProxyRateLimiter,
  RedisSlidingWindowRateLimiter,
} from "@/sandbox/proxy/rate-limit.ts";
import { createRuntimeBrowseAuthorityResolver } from "@/sandbox/proxy/runtime-session-authority.ts";
import { configureSandboxTokenDenylist } from "@/sandbox/proxy/tokens.ts";
import {
  createHostRunningWorkspaceFileReader,
  createHostSiteManagementWorkspaceProjector,
} from "@/sandbox/site-management-workspace-projector.ts";
import { DEFAULT_BILLING_MARGIN_PERCENT, loadConfigSafe } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";
import { redactPathSecrets } from "@/shared/redact-url-secrets.ts";
import { serverProviderKey } from "@/shared/server-provider-keys.ts";
import { loadSupportMessengerIdentitySecret } from "@/support-messenger/messenger-identity.ts";
import { createAppsComposition, createHostAppsRuntime } from "./apps-composition.ts";
import {
  uploadChunkAdmissionLimit,
  withAuthenticatedUploadChunkAdmission,
} from "./authenticated-upload-chunk-admission.ts";
import { type AuthContext, createAuthMiddleware } from "./middleware/auth.ts";
import { applyCors, handlePreflight, initCors, isPreflight } from "./middleware/cors.ts";
import { rejectCrossSiteCookieWrite } from "./middleware/cross-site-write-guard.ts";
import { withErrorHandler } from "./middleware/error-handler.ts";
import { planWriteAdmission } from "./middleware/plan-write-guard.ts";
import { createRateLimiter } from "./middleware/rate-limit.ts";
import { requireAgentSessionViewer } from "./middleware/require-owner.ts";
import { createPersonalConnectionComposition } from "./personal-connection-composition.ts";
import {
  checkPreAuthMutationRateLimit,
  createPreAuthMutationLimiters,
  preAuthClientIp,
} from "./pre-auth-mutation-rate-limit.ts";
import { createProjectsRoutesComposition } from "./projects-routes-composition.ts";
import { assignRequestId } from "./request-id.ts";
import { createRouteDispatcher, type RouteEntry } from "./route-registry.ts";
import { createAdminCommentsHandlers } from "./routes/admin-comments.ts";
import { createAdminConsistencyHandlers } from "./routes/admin-consistency.ts";
import { createAdminMarketplaceRouteEntries } from "./routes/admin-marketplace-route-entries.ts";
import { createServerAdminOperationsRouteEntries } from "./routes/admin-operations-route-entries.ts";
import { buildAdminOverviewRouteEntries } from "./routes/admin-overview.ts";
import { createAdminProfilesRouteEntries } from "./routes/admin-profiles-route-entries.ts";
import { buildAdminProviderCreditSettingsRouteEntries } from "./routes/admin-provider-credit-settings.ts";
import { createAdminScheduledRunHandlers } from "./routes/admin-scheduled-runs.ts";
import { createAdminSessionsHandlers } from "./routes/admin-sessions.ts";
import { createAdminTeamsRouteEntries } from "./routes/admin-teams.ts";
import { createAdminUsageHandlers } from "./routes/admin-usage.ts";
import { createAdminUserTableRouteEntries } from "./routes/admin-user-table-route-entries.ts";
import { createAdminUsersHandlers } from "./routes/admin-users.ts";
import {
  type AudioTranscriptionUsageStore,
  createAgentAudioTranscriptionHandler,
} from "./routes/agent-audio-transcription.ts";
import { createAgentCheckpointHandler } from "./routes/agent-checkpoint.ts";
import {
  createAgentCommentSendAsMessageHandler,
  createAgentCommentsBatchSendHandler,
  createAgentCommentsHandler,
} from "./routes/agent-comments.ts";
import {
  createManualCompactionPolicy,
  ManualCompactionBillingUnavailableError,
} from "./routes/agent-compact-policy.ts";
import { createAgentCwdHandler } from "./routes/agent-cwd.ts";
import { routeAgentCwdRequest } from "./routes/agent-cwd-routes.ts";
import { createAgentDevServerHandler } from "./routes/agent-dev-server.ts";
import { createAgentEventsSseHandler } from "./routes/agent-events-sse.ts";
import { createAgentFileUsageHandler } from "./routes/agent-file-usage.ts";
import { createAgentInterruptRouteEntries } from "./routes/agent-interrupt.ts";
import {
  type AgentMessageMentionHook,
  type AgentMessageQueue,
  type AgentMessageTitleHook,
  createAgentCompactHandler,
  createAgentMessageHandler,
  createAgentMessageResetHandler,
} from "./routes/agent-message.ts";
import { createAgentMessageFeedbackRouteEntries } from "./routes/agent-message-feedback.ts";
import { createAgentQuestionHandler } from "./routes/agent-question.ts";
import { createAgentTaskMoveRouteEntries, createPersonTaskStatusPlacer } from "./routes/agent-task-move.ts";
import { createAuthHandlers } from "./routes/auth.ts";
import { buildServerBrowserRouteEntries, type ServerBrowserDeps } from "./routes/browser.ts";
import { createBrowserStreamRelay } from "./routes/browser-stream-ws.ts";
import { createCanvasItemsRoutes } from "./routes/canvas-items.ts";
import { createCommentsHandlers } from "./routes/comments.ts";
import { createCommentSendAsMessageHandler as createLegacyCommentSendAsMessageHandler } from "./routes/comments-send-as-message.ts";
import { createConsistencyAssetsRoutes } from "./routes/consistency-assets.ts";
import { createConsistencyFactsRoutes } from "./routes/consistency-facts.ts";
import { createCustomMcpOAuthRoutes } from "./routes/custom-mcp-oauth-routes.ts";
import { createDesignMdRoutes } from "./routes/design-md.ts";
import { createExportHandlers } from "./routes/export.ts";
import { createFigmaRoutes } from "./routes/figma.ts";
import { createFigmaOAuthRoutes } from "./routes/figma-oauth.ts";
import { createFilesRoutes } from "./routes/files.ts";
import { createFilesArchiveRoutes } from "./routes/files-archive.ts";
import { createFoldersRoutes } from "./routes/folders.ts";
import { createForumHandlers } from "./routes/forum.ts";
import { createGalleryRouteHandlers } from "./routes/gallery-wiring.ts";
import { createGuestCommentsHandler } from "./routes/guest-comments.ts";
import { createHumanBriefMessageHandler } from "./routes/human-brief-message-route.ts";
import { createImportUploadsHandlers } from "./routes/import-uploads.ts";
import { createImportsHandlers } from "./routes/imports.ts";
import { buildKeychainRouteEntries } from "./routes/keychain.ts";
import { createLinksRoutes } from "./routes/links.ts";
import { createMarketingVisitorRouteEntries } from "./routes/marketing-visitor.ts";
import { createMcpRoutes } from "./routes/mcp.ts";
import { createMcpOAuthRoutes } from "./routes/mcp-oauth.ts";
import { createMessagesRoutes } from "./routes/messages.ts";
import { buildModelAccessRouteEntries } from "./routes/model-access.ts";
import { createOgRouteHandler } from "./routes/og.ts";
import { createOgDeps } from "./routes/og-deps.ts";
import { createOnboardingHandlers } from "./routes/onboarding.ts";
import { createProductConversionEventRoutes } from "./routes/product-conversion-events.ts";
import { createProjectEventsSseHandler } from "./routes/project-events-sse.ts";
import { createProjectFavoriteRoutes } from "./routes/project-favorites.ts";
import { createProjectFileSemanticsRoutes } from "./routes/project-file-semantics.ts";
import { createProjectVideoWriteRoutes } from "./routes/project-video-writes.ts";
import { createPushRouteHandlers } from "./routes/push-wiring.ts";
import { createRuntimeBillingWebhookHandler } from "./routes/runtime-billing-webhook.ts";
import { createRuntimePreviewGatewayHandler, isRuntimePreviewPath } from "./routes/runtime-preview.ts";
import { createRuntimeRunnerHandlers } from "./routes/runtime-runner.ts";
import { createRuntimeServerHandlers } from "./routes/runtime-servers.ts";
import { createScheduledRunHandlers, type ScheduledRunFire } from "./routes/scheduled-runs.ts";
import { createSessionCommentsHandler } from "./routes/session-comments.ts";
import { createSessionProjectHandler } from "./routes/session-project.ts";
import { createSidebarNavigationRoutes } from "./routes/sidebar-navigation.ts";
import { createSiteAppProxyHandler } from "./routes/site-app-proxy.ts";
import { createSitesRoutes } from "./routes/sites.ts";
import { legacySiteRedirectResponse } from "./routes/sites-helpers.ts";
import { createSupportMessengerRouteEntries } from "./routes/support-messenger.ts";
import { stopTaskAppRuntime } from "./routes/task-app-runtime-cleanup.ts";
import { createTaskNoteRouteEntries } from "./routes/task-notes.ts";
import { createTaskStartRouteEntries } from "./routes/task-start.ts";
import { createTasksHandlers } from "./routes/tasks.ts";
import { createTeamSettingsRouteEntries } from "./routes/team-settings-route-entries.ts";
import { createTeammateTaskRouteEntries } from "./routes/teammate-task.ts";
import { createTeamHandlers } from "./routes/teams.ts";
import { createUrlImportsRoutes } from "./routes/url-imports.ts";
import { createUserAvatarHandlers } from "./routes/user-avatar.ts";
import { createUserProfileHandlers } from "./routes/user-profiles.ts";
import {
  createVercelAppDomainProxyHandler,
  vercelAppDomainNotFoundResponse,
} from "./routes/vercel-app-domain-proxy.ts";
import { withVercelAppTaskLock } from "./routes/vercel-app-task-lock.ts";
import { createVideoCommentRoutes } from "./routes/video-comments.ts";
import { createVideoStudioRoutes } from "./routes/video-studio.ts";
import { createSandboxBrokerDeps } from "./sandbox-broker-deps.ts";
import { createServerAdminObservabilityHandlers } from "./server-admin-observability-handlers.ts";
import { createServerAgentArtifactHandlers } from "./server-agent-artifact-handlers.ts";
import { createArtifactAccessGuards } from "./server-artifact-access.ts";
import { createArtifactRequestHandlers } from "./server-artifact-handlers.ts";
import { createServerBackgroundMaintenance } from "./server-background-maintenance.ts";
import { createBriefPlannerServerScope } from "./server-brief-planner.ts";
import { createServerInviteHandlers } from "./server-invite-handlers.ts";
import { type ApiServer, type HostBrokerProxyDeps, listenApiServer, routeHostBrokerProxies } from "./server-listen.ts";
import { createServerMemoryHandlers } from "./server-memory-handlers.ts";
import { createServerOperationalHandlers } from "./server-operational-handlers.ts";
import {
  createWaitlistHandler,
  hasAuthCredential,
  notFoundResponse,
  rootResponse,
  unauthorizedResponse,
} from "./server-request-helpers.ts";
import { buildAccountSafetyRouteEntries } from "./server-route-account-safety-entries.ts";
import { buildAdminSwitchRouteEntries } from "./server-route-admin-switch-entries.ts";
import { createAgentConversationServerScope } from "./server-route-agent-conversation-entries.ts";
import { createAwesomicRouteScope } from "./server-route-awesomic-entries.ts";
import { createConnectServerScope } from "./server-route-connect-entries.ts";
import { buildServerRouteEntries } from "./server-route-entries.ts";
import { createExploreServerScope } from "./server-route-explore-entries.ts";
import { createServerSkillsHandlers } from "./server-skills-handlers.ts";
import { createServerTaskNotificationHandlers } from "./server-task-notification-handlers.ts";
import { createSignInRoutesComposition } from "./sign-in-routes-composition.ts";
import { createSseAccessChecks } from "./sse-access-revalidation.ts";
import { createTaskStore } from "./task-db.ts";
import { UserSseConnectionRegistry } from "./user-sse-connection-registry.ts";
import { jsonResponse, matchRunId } from "./utils.ts";

const AVATAR_ROUTE_PATH = /^\/users\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/avatar$/i;

// Public-profile routes under /users/:id/* (id validated inside the handler).
const PROFILE_ROUTE_PATH = /^\/users\/([^/]+)\/profile$/;
const SHOWCASE_ROUTE_PATH = /^\/users\/([^/]+)\/showcase$/;
const SHOWCASE_REORDER_ROUTE_PATH = /^\/users\/([^/]+)\/showcase\/reorder$/;

/** AI billing services and links come straight from `createBillingComposition` (see its field docs). */
export interface ServerDeps extends BillingComposition, ChatCoreDeps {
  /** Dedicated session pool for Vercel app receipt mutations that span provider I/O. Main always supplies it. */
  devServerOperationLockPool?: Pick<PgPool, "connect">;
  /** The worker's dedicated turn-lock pool, for project VM lifecycle locks. */
  runtimeTurnLockPool?: Pick<PgPool, "connect">;
  eventBus: EventBus;
  eventStore: EventStore;
  /** Project-scoped pub/sub for ephemeral UI events (URL crawl status). */
  projectEventBus?: import("@/events/project-event-bus.ts").ProjectEventBus;
  queueManager?: QueueManager;
  port: number;
  /** Test override; production reads the OpenAI key per request through `serverProviderKey`. */
  openAiApiKey?: string;
  costAggregator?: import("@/monitoring/cost-aggregator.ts").CostAggregator;
  requireAuth?: boolean;
  webPushConfig?: import("@/push/web-push-config.ts").WebPushConfig;
  corsOrigins?: string[];
  audioTranscriptionUsageStore?: AudioTranscriptionUsageStore;
  billingEnabled?: boolean;
  /**
   * v2 agent loop (Phase 1). Optional — when unset, `/agent/message` and
   * `/agent/sessions/*` routes return 404. Bootstrap (`main.ts`) wires
   * the store + bus + queue helper once Phase 1 is fully mounted.
   */
  agentSessionStore?: AgentSessionStore;
  chatEventBus?: ChatEventBus;
  /** Cheap model used to summarize a transcript during manual /compact. */
  compactSummaryModel?: string;
  agentMessageQueue?: AgentMessageQueue;
  /** Pushes between the people on an assigned task (assignment, chat notes); unset in tests. */
  taskAssignmentNotifier?: import("@/push/task-assignment-notifier.ts").TaskAssignmentNotifier;
  /** Optional Haiku-driven task title upkeep, invoked after every user turn; title-updater.ts decides whether the title changes. */
  agentMessageTitleHook?: AgentMessageTitleHook;
  /** Follows and pushes teammates tagged in a newly accepted Studio chat, staged-comment send, or teammate-task message. */
  agentMessageMentionHook?: AgentMessageMentionHook;
  agentInterruptRegistry?: AgentInterruptRegistry;
  agentQuestionRuntime?: AgentQuestionRuntime;
  /** Reaches the worker that owns a live turn, for the brokered `run_agent` tool. */
  runAgentCaller?: RunAgentCaller;
  /** Shared durable guard used by both the worker pause and question-answer resume paths. */
  sessionBudgetGuard?: DurableSessionBudgetGuard;
  /** Scheduled-runs data layer. When unset, /scheduled-runs routes return 404. */
  schedulingService?: import("@/scheduling/scheduling-service.ts").SchedulingStore;
  /** Orchestrates a manual fire for POST /scheduled-runs/:id/run-now (wired in main.ts). */
  scheduledRunFire?: ScheduledRunFire;
  /** Shared cross-worker fence for host turns and credential-bearing connection flows. */
  acquireHostProviderAuthLease?: () => Promise<ProviderAuthHostLease>;
  /**
   * Cloudflare for SaaS registration for client custom domains. Null (or unset)
   * means this server cannot connect custom domains and the Domains routes say so.
   */
  customHostnames?: import("@/integrations/cloudflare-custom-hostnames.ts").CustomHostnameRegistry | null;
  /** DigitalOcean runtime server add-on (RFC). When unset, /runtime/servers/* 404. */
  runtimeServerStore?: import("@/runtime/runtime-server-store.ts").RuntimeServerStore;
  /**
   * Mirrors config.runtimeServersEnabled. Checkout/quote are gated on this so a
   * team is never charged for a server in a config where the provisioning
   * daemon is OFF (Stripe key present but RUNTIME_SERVERS_ENABLED=false).
   */
  runtimeServersEnabled?: boolean;
  runtimeEventStore?: import("@/runtime/runtime-event-store.ts").RuntimeEventStore;
  runtimeTokenStore?: import("@/runtime/runtime-token-store.ts").RuntimeTokenStore;
  /** Required durable authority whenever the Vercel sandbox broker is enabled. */
  cursorIssuerLifecycleStore?: CursorIssuerLifecycleQuery;
  /** Runner RPC transport for paid DigitalOcean runtime dev-server operations. */
  runtimeRunnerTransport?: RunnerRpcTransport;
  runtimeAppStatusTimeoutMs?: number;
  runtimeRunnerTunnelBroker?: RuntimeRunnerTunnelBroker;
  runtimeRunnerPreviewTunnel?: Pick<RuntimeRunnerTunnelBroker, "enqueuePreview">;
  retireCloudRunnerServer?: CloudRunnerServerRetirer;
  retireCloudRunnerProjectRunners?: CloudRunnerProjectRunnersRetirer;
  wakeProjectRuntime?: (projectId: string) => void;
  /** Late-bound because the Drive/VM lease composition is created after the HTTP server. */
  projectRuntimeMove?: () => ProjectRuntimeMove | null;
  runtimeBillingService?: import("@/runtime/runtime-billing-service.ts").RuntimeBillingService;
  runtimeProvisioningWorker?: import("@/runtime/provisioning-worker.ts").ProvisioningWorker;
  /** Separate Stripe webhook secret for the runtime subscription endpoint. */
  stripeRuntimeWebhookSecret?: string;
  installState?: import("@/auth/setup-code.ts").InstallState;
  legacyRoutes?: boolean;
  /** Runtime admission is separate from liveness: /ready must fail closed while a selected paid runtime is unproven. */
  runtimeAdmissionReady?: () => boolean;
  /** /health fails while draining so the proxy sends new traffic to the other worker slot. */
  isShuttingDown?: () => boolean;
  /** The in-app browser (REST, login routes, tab stream); absent when its store is not wired. */
  browser?: ServerBrowserDeps;
  /** False for the broker-only runner hub, which must not own background maintenance. */
  runsAgentTurns?: boolean;
}

export interface ServerInstance {
  /** The underlying Bun.serve server. */
  server: Pick<ApiServer, "fetch" | "url" | "port" | "hostname" | "stop">;
  /** Atomically fence one exact Cursor issuer and evict its derived JWTs. */
  closeCursorJwtIssuer(issuer: CursorJwtIssuer, sandboxName: string): Promise<number>;
  /** The agent's Trends tool host, for the worker's in-process lane; absent without session files or questions. */
  trendsSubmitRuntime?: Omit<TrendsSubmitToolRuntime, "currentMessageId">;
  /** Stop the server. */
  stop(): Promise<void>;
}

export function createManualCompactionPolicyForServer(
  deps: Pick<ServerDeps, "redis" | "billingService" | "billingEnabled">,
) {
  if (!deps.billingService && !deps.billingEnabled) return undefined;
  return createManualCompactionPolicy({
    redis: deps.redis,
    checkQuota:
      deps.billingService?.checkQuota ??
      (async () => {
        throw new ManualCompactionBillingUnavailableError();
      }),
  });
}

export function createServer(deps: ServerDeps): ServerInstance {
  const userSseConnections = new UserSseConnectionRegistry();
  const legacyRoutes = deps.legacyRoutes ?? false;
  const serverConfig = loadConfigSafe();
  // The sandbox broker proxies (/proxy/*) exist ONLY to serve in-sandbox agents
  // (they intentionally bypass user auth + IP rate-limit, gated instead by the
  // per-sandbox HMAC token). Mount them only when the feature is enabled so a
  // non-sandbox deployment presents zero attack surface there (404). The flag is
  // an env var, so a change already requires a restart — reading it once at boot
  // matches the kill-switch model (USE_VERCEL_SANDBOX=false + restart).
  const sandboxBrokerEnabled = serverConfig.useVercelSandbox === true;
  // Cross-worker account-drain guard + revocation denylist for the brokers. The
  // in-memory limiter/denylist only hold within one process; at >1 active worker
  // the per-sandbox cap would become cap×workers and a revoked token would stay
  // valid elsewhere. Back both with Redis (the brokers fail OPEN on a Redis error
  // so a blip can't 429 every in-sandbox call). Only when the feature is on.
  let sandboxProxyRateLimiter: ProxyRateLimiter | undefined;
  if (sandboxBrokerEnabled) {
    sandboxProxyRateLimiter = new RedisSlidingWindowRateLimiter(deps.redis, DEFAULT_PROXY_RATE_LIMIT);
    configureSandboxTokenDenylist(deps.redis);
  }
  // Initialize CORS allowlist
  if (deps.corsOrigins) {
    initCors(deps.corsOrigins);
  }

  // Embed config for the in-sandbox templates-RAG broker, resolved per search so an
  // OpenRouter key saved in Settings turns template search on without a restart.
  // Null without an OpenRouter key (optional on self-host): template search is off.
  if (!resolveOptionalEmbedConfig()) {
    createLogger("templates-rag").warn("Template search is off until an OpenRouter key is configured");
  }

  // DB-backed `rt_` token verification for the brokers (persistent DO servers).
  // Undefined when the runtime-server feature is off → brokers 401 rt_ tokens.
  const runtimeTokenStore = deps.runtimeTokenStore;
  const verifyRuntimeProxyToken = runtimeTokenStore
    ? (input: { token: string; audience: RuntimeTokenAudience; sessionId: string }) => runtimeTokenStore.verify(input)
    : undefined;
  const isRuntimeProxyTokenActive = runtimeTokenStore?.isActive?.bind(runtimeTokenStore);
  const runningWorkspaceDeps = {
    runtimeServerStore: deps.runtimeServerStore,
    runtimeTokenStore: deps.runtimeTokenStore,
    runtimeRunnerTransport: deps.runtimeRunnerTransport,
  };
  const siteManagementWorkspaceProjector = createHostSiteManagementWorkspaceProjector(runningWorkspaceDeps);
  const v2AgentCwd = deps.agentSessionStore
    ? createAgentCwdHandler(deps.pool, deps.agentSessionStore, undefined, undefined, {
        projectEvents: deps.projectEventBus,
      })
    : null;
  // The agent's Trends tool submits through this same file handler, in the
  // worker (in-process Claude) and in the broker (sandboxed agents) alike. The
  // stored share link needs the real app origin, so an unset PUBLIC_APP_URL
  // (whose parsed fallback is a localhost dev origin) leaves the tool off.
  const trendsSubmitRuntime: ServerInstance["trendsSubmitRuntime"] =
    v2AgentCwd && deps.agentQuestionRuntime && process.env.PUBLIC_APP_URL?.trim() && serverConfig.publicAppUrl
      ? {
          pool: deps.pool,
          agentCwd: v2AgentCwd,
          galleryPublishRoot: loadGalleryPublishConfig().publishRoot,
          publicAppUrl: serverConfig.publicAppUrl,
          questions: deps.agentQuestionRuntime,
        }
      : undefined;
  if (!trendsSubmitRuntime && v2AgentCwd && deps.agentQuestionRuntime) {
    createLogger("trends-submit").warn("Trends submit tool is off: PUBLIC_APP_URL is not set");
  }
  const hostAppsRuntime = createHostAppsRuntime(deps, serverConfig);
  const sandboxToolBrokerDeps: SandboxToolBrokerRouteDeps = {
    pool: deps.pool,
    rateLimiter: sandboxProxyRateLimiter,
    templatesRagEmbedConfig: resolveOptionalEmbedConfig,
    verifyRuntimeToken: verifyRuntimeProxyToken,
    runtimeTokenStore,
    siteManagementWorkspaceProjector,
    projectEventBus: deps.projectEventBus,
    agentSessionStore: deps.agentSessionStore,
    queue: deps.agentMessageQueue,
    agentQuestionRuntime: deps.agentQuestionRuntime,
    schedulingService: deps.schedulingService,
    chatEventBus: deps.chatEventBus,
    notifyProjectChatsChanged: (projectId) =>
      publishProjectEvent(deps.redis, projectId, { type: PROJECT_CHATS_CHANGED_EVENT_TYPE, payload: {} }),
    trendsSubmit: trendsSubmitRuntime,
    readRunningWorkspaceFile: createHostRunningWorkspaceFileReader(runningWorkspaceDeps),
    apps: hostAppsRuntime,
    runAgent: deps.runAgentCaller,
    ...deps.browser?.brokerDeps,
  };
  const cursorProxyDeps = createCursorProxyDeps({
    pool: deps.pool,
    redis: deps.redis,
    sandboxBrokerEnabled,
    rateLimiter: sandboxProxyRateLimiter,
    verifyRuntimeToken: verifyRuntimeProxyToken,
    verifyBoundRuntimeToken: runtimeTokenStore?.verifyBoundTurn?.bind(runtimeTokenStore),
    isRuntimeTokenActive: isRuntimeProxyTokenActive,
    issuerLifecycleStore: deps.cursorIssuerLifecycleStore,
  });
  const admitVercelSandboxLlmRequest = cursorProxyDeps.admitSandboxLlmRequest;
  // Billing floor for rt_-authenticated LLM traffic (runtime servers only):
  // observations land in runtime_llm_usage; the reconciliation sweep bills the
  // excess over turn-reported usage. Off with the runtime-server feature.
  const recordRuntimeLlmUsage = runtimeTokenStore ? createRuntimeLlmUsageRecorder(deps.pool) : undefined;
  // sbx_/media broker proxy dependencies (billing floor, provider
  // admission, anthropic hardening knobs, media policy/ledger). Constructed in a
  // factory so this money-path wiring is unit-testable and server.ts stays under
  // the large-file rule; the sbx_ pieces are `undefined` when the sandbox broker
  // is off, so non-sandbox deployments are unchanged.
  const {
    resolveOpenAiUpstream,
    recordSandboxLlmUsage,
    anthropicMaxRequestBytes,
    openRouterImageModelIds,
    openRouterVideoModelIds,
    resolveOpenRouterMediaPolicy,
    admitOpenRouterImageRequest,
    observeBrokeredMediaSpend,
    mediaRequestReplay,
  } = createSandboxBrokerDeps({
    pool: deps.pool,
    redis: deps.redis,
    sandboxBrokerEnabled,
    checkQuota: deps.billingService?.checkQuota,
  });

  // Auth middleware (needed by route handlers below)
  const { withAuth, withOptionalAuth } = createAuthMiddleware(deps.pool);
  /** Auth guard: strict when REQUIRE_AUTH=true, permissive otherwise (backward compat). */
  const authGuard = deps.requireAuth ? withAuth : withOptionalAuth;
  const artifactAccess = createArtifactAccessGuards({ pool: deps.pool, withAuth });
  const artifactHandlers = createArtifactRequestHandlers({ artifactAccess, pool: deps.pool });

  const waitlistHandler = withErrorHandler(createWaitlistHandler(deps.pool));
  const exportHandlers = createExportHandlers(deps.pool);
  const wrappedExportHandler = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => exportHandlers.handle(req, ctx)),
  );

  // v2 agent routes (Phase 1) — mounted only when bootstrap provides all v2 deps.
  // When any dep is missing we leave the handlers null; the dispatch table
  // falls through to the 404 default, exactly as if the route weren't defined.
  const v2AgentMessageHandler =
    deps.agentSessionStore && deps.chatEventBus && deps.agentMessageQueue
      ? withErrorHandler(
          withAuth((req: Request, ctx: AuthContext) =>
            createAgentMessageHandler(
              deps.pool,
              deps.agentSessionStore as AgentSessionStore,
              deps.agentMessageQueue as AgentMessageQueue,
              deps.chatEventBus as ChatEventBus,
              {
                onUserMessage: deps.agentMessageTitleHook,
                onUserMessageMentions: deps.agentMessageMentionHook,
                billingService: deps.billingService,
              },
            )(req, ctx),
          ),
        )
      : null;
  const v2HumanBriefMessageHandler = createHumanBriefMessageHandler({
    ...deps,
    // Read at request time: `marketplace` is composed further down.
    matchingFirst: { afterFirstMessage: (ctx, taskId) => marketplace.matchingFirst.afterFirstMessage(ctx, taskId) },
    withAuth,
  });
  const agentAudioTranscriptionHandler = deps.audioTranscriptionUsageStore
    ? withErrorHandler(
        withAuth(
          createAgentAudioTranscriptionHandler({
            pool: deps.pool,
            getApiKey: () => deps.openAiApiKey ?? serverProviderKey("openai") ?? "",
            checkQuota: deps.billingService?.checkQuota,
            usageStore: deps.audioTranscriptionUsageStore,
            lock: createRedisIdempotencyLock(deps.redis),
          }),
        ),
      )
    : null;
  const v2AgentTaskSessionHandler = deps.agentSessionStore
    ? withErrorHandler(
        withAuth((req: Request, ctx: AuthContext) =>
          createAgentTaskSessionHandler(
            deps.pool,
            deps.agentSessionStore as AgentSessionStore,
            deps.billingService,
          )(req, ctx),
        ),
      )
    : null;
  // The brief planner's routes live in their own module: this host is over 2000 lines.
  const briefPlannerScope = createBriefPlannerServerScope(deps, { withAuth });
  // One shared per-worker token cache: the dev-server route runs its factory PER
  // REQUEST (below), so the cache must live at server scope to survive across the
  // 2s status polls it exists to de-duplicate. Also handed to the runtime-server
  // route so the project app-card mints preview URLs through the same cache.
  const runtimeTokenCache = deps.runtimeTokenStore ? new RuntimeTokenCache(deps.runtimeTokenStore) : undefined;
  const vercelAppDomainStore = createVercelAppDomainStore(deps.pool);
  const withDedicatedVercelAppTaskLock = <T>(taskId: string, operation: () => Promise<T>) =>
    withVercelAppTaskLock({ pool: deps.devServerOperationLockPool ?? deps.pool, taskId, operation });
  const v2AgentDevServerHandler = deps.agentSessionStore
    ? withErrorHandler(
        withAuth((req: Request, ctx: AuthContext) =>
          createAgentDevServerHandler(
            deps.pool,
            deps.agentSessionStore as AgentSessionStore,
            defaultAgentDevServerManager,
            {
              runtimeServerStore: deps.runtimeServerStore,
              runtimeTokenStore: deps.runtimeTokenStore,
              runtimeTokenCache,
              runtimeRunnerTransport: deps.runtimeRunnerTransport,
              withVercelAppTaskLock: withDedicatedVercelAppTaskLock,
              vercelAppDomainStore,
            },
          )(req, ctx),
        ),
      )
    : null;
  const v2AgentMessageResetHandler = deps.agentSessionStore
    ? withErrorHandler(
        withAuth((req: Request, ctx: AuthContext) => createAgentMessageResetHandler(deps.pool)(req, ctx)),
      )
    : null;
  const manualCompactionPolicy = createManualCompactionPolicyForServer(deps);
  const v2AgentCompactHandler =
    deps.agentSessionStore && deps.chatEventBus
      ? withErrorHandler(
          withAuth((req: Request, ctx: AuthContext) =>
            createAgentCompactHandler(
              deps.pool,
              deps.agentSessionStore as AgentSessionStore,
              deps.chatEventBus as ChatEventBus,
              {
                summaryModel: deps.compactSummaryModel,
                ...(manualCompactionPolicy ? { policy: manualCompactionPolicy } : {}),
              },
            )(req, ctx),
          ),
        )
      : null;
  const agentSseAccess = createSseAccessChecks(deps.pool);
  const v2AgentEventsSseRaw =
    deps.agentSessionStore && deps.chatEventBus
      ? createAgentEventsSseHandler(deps.agentSessionStore, deps.chatEventBus, userSseConnections)
      : null;
  const v2AgentEventsSseHandler = v2AgentEventsSseRaw
    ? withErrorHandler(
        withAuth(async (req: Request, ctx: AuthContext) => {
          const m = new URL(req.url).pathname.match(/^\/agent\/sessions\/([0-9a-f-]+)\/events$/i);
          if (!m) {
            return new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
              status: 404,
              headers: { "Content-Type": "application/json" },
            });
          }
          const sessionId = m[1] ?? "";
          await requireAgentSessionViewer(deps.pool, sessionId, ctx);
          return v2AgentEventsSseRaw(req, sessionId, ctx.userId, agentSseAccess.agentSession(ctx, sessionId));
        }),
      )
    : null;
  const v2SessionProjectHandler = withErrorHandler(withAuth(createSessionProjectHandler(deps.pool).handle));
  const v2AgentCheckpoint = deps.agentSessionStore
    ? createAgentCheckpointHandler(deps.pool, deps.agentSessionStore)
    : null;
  const { v2AgentArtifactDiscoveryHandler, v2AgentPresentationExportHandler } = createServerAgentArtifactHandlers({
    pool: deps.pool,
    agentSessionStore: deps.agentSessionStore,
    withAuth,
  });
  const v2AgentQuestion =
    deps.agentSessionStore && deps.agentQuestionRuntime && deps.agentMessageQueue
      ? createAgentQuestionHandler(
          deps.pool,
          deps.agentSessionStore,
          deps.agentQuestionRuntime,
          deps.agentMessageQueue,
          deps.sessionBudgetGuard,
          deps.billingService,
        )
      : null;
  const v2AgentComments = createAgentCommentsHandler(deps.pool, deps.projectEventBus);
  const v2AgentCommentsHandler = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => v2AgentComments.handle(req, ctx)),
  );
  // Guest comments on a public preview: anonymous-allowed, authorized by the
  // target file being shared `public` (reuses the cwd read gate). Available only
  // when the cwd handler is wired (needs the session store).
  const v2GuestComments = v2AgentCwd ? createGuestCommentsHandler(deps.pool, v2AgentCwd, deps.projectEventBus) : null;
  const v2GuestCommentsHandler = v2GuestComments
    ? withErrorHandler(withOptionalAuth((req: Request, ctx: AuthContext) => v2GuestComments.handle(req, ctx)))
    : null;
  // Authenticated comments on a session preview (chatless/shared): a signed-in
  // viewer with project access comments as themselves (§37 Bug 4). Authorized by
  // the same cwd read gate that lets them open the preview.
  const v2SessionComments = v2AgentCwd
    ? createSessionCommentsHandler(deps.pool, v2AgentCwd, deps.projectEventBus)
    : null;
  const v2SessionCommentsHandler = v2SessionComments
    ? withErrorHandler(withAuth((req: Request, ctx: AuthContext) => v2SessionComments.handle(req, ctx)))
    : null;
  const v2AgentFileUsageRaw = createAgentFileUsageHandler(deps.pool);
  const v2AgentFileUsageHandler = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => v2AgentFileUsageRaw(req, ctx)),
  );
  const videoStudioRoutes = createVideoStudioRoutes(deps.pool, deps.projectEventBus, { userSseConnections });
  const projectVideoWriteRoutes = createProjectVideoWriteRoutes({ pool: deps.pool });
  const wrappedPutProjectVideoComposition = withErrorHandler(withAuth(projectVideoWriteRoutes.putComposition));
  const wrappedPostProjectVideoExport = withErrorHandler(withAuth(projectVideoWriteRoutes.postExport));
  const wrappedPostProjectVideoAsset = withErrorHandler(withAuth(projectVideoWriteRoutes.postAsset));
  const wrappedListVideoProjects = withErrorHandler(withAuth(videoStudioRoutes.listVideoProjects));
  const wrappedCreateVideoProject = withErrorHandler(withAuth(videoStudioRoutes.createVideoProject));
  const wrappedGetOrCreateVideoAgentTask = withErrorHandler(withAuth(videoStudioRoutes.getOrCreateAgentTask));
  const wrappedGetVideoProject = withErrorHandler(withAuth(videoStudioRoutes.getVideoProject));
  const wrappedUpdateVideoProject = withErrorHandler(withAuth(videoStudioRoutes.updateVideoProject));
  const wrappedDeleteVideoProject = withErrorHandler(withAuth(videoStudioRoutes.deleteVideoProject));
  const wrappedSaveVideoProjectGraph = withErrorHandler(withAuth(videoStudioRoutes.saveVideoProjectGraph));
  const wrappedDraftStoryboardComposition = withErrorHandler(withAuth(videoStudioRoutes.draftStoryboardComposition));
  const wrappedPreviewStoryboardComposition = withErrorHandler(
    withAuth(videoStudioRoutes.previewStoryboardComposition),
  );
  const wrappedApplyStoryboardComposition = withErrorHandler(withAuth(videoStudioRoutes.applyStoryboardComposition));
  const wrappedGenerateVideoNode = withErrorHandler(withAuth(videoStudioRoutes.generateNode));
  const wrappedCancelVideoJob = withErrorHandler(withAuth(videoStudioRoutes.cancelJob));
  const wrappedGetVideoJob = withErrorHandler(withAuth(videoStudioRoutes.getJob));
  const wrappedExportVideoProject = withErrorHandler(withAuth(videoStudioRoutes.exportProject));
  const wrappedVideoProjectEvents = withErrorHandler(withAuth(videoStudioRoutes.videoEvents));
  const wrappedGetVideoAsset = withErrorHandler(withAuth(videoStudioRoutes.getAsset));
  const wrappedDeleteVideoAsset = withErrorHandler(withAuth(videoStudioRoutes.deleteAsset));
  const wrappedVideoImageUploadInit = withErrorHandler(withAuth(videoStudioRoutes.imageUploadInit));
  const wrappedVideoImageStreamUpload = withErrorHandler(withAuth(videoStudioRoutes.imageStreamUpload));
  const wrappedVideoImageUploadComplete = withErrorHandler(withAuth(videoStudioRoutes.imageUploadComplete));
  const wrappedSwapClip = withErrorHandler(withAuth(videoStudioRoutes.swapClip));

  const videoCommentRoutes = createVideoCommentRoutes(deps.pool, deps.projectEventBus);
  const wrappedCreateVideoComment = withErrorHandler(withAuth(videoCommentRoutes.createComment));
  const wrappedUpdateVideoComment = withErrorHandler(withAuth(videoCommentRoutes.updateComment));
  const wrappedDeleteVideoComment = withErrorHandler(withAuth(videoCommentRoutes.deleteComment));
  const wrappedReviseScene = withErrorHandler(withAuth(videoCommentRoutes.reviseScene));
  const productConversionEventRoutes = createProductConversionEventRoutes(deps.pool);
  const wrappedCreateProductConversionEvent = withErrorHandler(withAuth(productConversionEventRoutes.createEvent));
  const v2AgentCwdHandler = v2AgentCwd
    ? withErrorHandler(withOptionalAuth((req: Request, ctx: AuthContext) => routeAgentCwdRequest(v2AgentCwd, req, ctx)))
    : null;
  const v2AgentCheckpointHandler = v2AgentCheckpoint
    ? withErrorHandler(
        withAuth((req: Request, ctx: AuthContext) => {
          const pathname = new URL(req.url).pathname;
          const restoreMatch = pathname.match(/^\/agent\/sessions\/([0-9a-f-]+)\/checkpoints\/([0-9a-f-]+)\/restore$/i);
          if (restoreMatch) {
            return v2AgentCheckpoint.restore(req, restoreMatch[1] ?? "", restoreMatch[2] ?? "", ctx);
          }
          const m = pathname.match(/^\/agent\/sessions\/([0-9a-f-]+)\/checkpoints$/i);
          if (!m) {
            return Promise.resolve(
              new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
                status: 404,
                headers: { "Content-Type": "application/json" },
              }),
            );
          }
          if (req.method === "POST") return v2AgentCheckpoint.create(req, m[1] ?? "", ctx);
          if (req.method === "GET") return v2AgentCheckpoint.list(req, m[1] ?? "", ctx);
          return Promise.resolve(
            new Response(JSON.stringify({ error: "Method Not Allowed", code: "METHOD_NOT_ALLOWED" }), {
              status: 405,
              headers: { "Content-Type": "application/json" },
            }),
          );
        }),
      )
    : null;
  const v2AgentQuestionHandler = v2AgentQuestion
    ? withErrorHandler(
        withAuth((req: Request, ctx: AuthContext) => {
          const pathname = new URL(req.url).pathname;
          const answerMatch = pathname.match(/^\/agent\/sessions\/([0-9a-f-]+)\/questions\/([0-9a-f-]+)\/answer$/i);
          if (answerMatch) {
            return v2AgentQuestion.answer(req, answerMatch[1] ?? "", answerMatch[2] ?? "", ctx);
          }
          const listMatch = pathname.match(/^\/agent\/sessions\/([0-9a-f-]+)\/questions$/i);
          if (listMatch) return v2AgentQuestion.list(req, listMatch[1] ?? "", ctx);
          return Promise.resolve(
            new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
              status: 404,
              headers: { "Content-Type": "application/json" },
            }),
          );
        }),
      )
    : null;

  const comments = createCommentsHandlers(deps.pool);
  const v2AgentCommentSendAsMessageHandler =
    deps.agentSessionStore && deps.chatEventBus && deps.agentMessageQueue
      ? withErrorHandler(
          withAuth((req: Request, ctx: AuthContext) => {
            const commentId = matchRunId(new URL(req.url).pathname, "/agent/comments/", "/send-as-message");
            if (!commentId) {
              return Promise.resolve(
                new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
                  status: 404,
                  headers: { "Content-Type": "application/json" },
                }),
              );
            }
            return createAgentCommentSendAsMessageHandler(
              deps.pool,
              deps.agentSessionStore as AgentSessionStore,
              deps.agentMessageQueue as AgentMessageQueue,
              deps.chatEventBus as ChatEventBus,
              { billingService: deps.billingService },
            )(req, commentId, ctx);
          }),
        )
      : null;
  const v2AgentCommentsBatchSendHandler =
    deps.agentSessionStore && deps.chatEventBus && deps.agentMessageQueue
      ? withErrorHandler(
          withAuth((req: Request, ctx: AuthContext) => {
            const taskId = matchRunId(new URL(req.url).pathname, "/agent/tasks/", "/comments/send-to-ai");
            if (!taskId) {
              return Promise.resolve(
                new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
                  status: 404,
                  headers: { "Content-Type": "application/json" },
                }),
              );
            }
            return createAgentCommentsBatchSendHandler(
              deps.pool,
              deps.agentSessionStore as AgentSessionStore,
              deps.agentMessageQueue as AgentMessageQueue,
              deps.chatEventBus as ChatEventBus,
              { billingService: deps.billingService, onUserMessageMentions: deps.agentMessageMentionHook },
            )(req, taskId, ctx);
          }),
        )
      : null;
  const legacyCommentSendAsMessageHandler =
    legacyRoutes && deps.agentSessionStore && deps.chatEventBus && deps.agentMessageQueue
      ? withErrorHandler(
          withAuth((req: Request, ctx: AuthContext) => {
            const commentId = matchRunId(new URL(req.url).pathname, "/comments/", "/send-as-message");
            if (!commentId) {
              return Promise.resolve(
                new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
                  status: 404,
                  headers: { "Content-Type": "application/json" },
                }),
              );
            }
            return createLegacyCommentSendAsMessageHandler(
              deps.pool,
              deps.agentSessionStore as AgentSessionStore,
              deps.agentMessageQueue as AgentMessageQueue,
              deps.chatEventBus as ChatEventBus,
              { billingService: deps.billingService },
            )(req, commentId, ctx);
          }),
        )
      : null;
  const wrappedCreateComment = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      const runId = matchRunId(url.pathname, "/runs/", "/comments");
      if (!runId) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return comments.handleCreateComment(req, runId, ctx);
    }),
  );
  const wrappedListComments = withErrorHandler(
    authGuard((req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      const runId = matchRunId(url.pathname, "/runs/", "/comments");
      if (!runId) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return comments.handleListComments(req, runId, ctx);
    }),
  );
  const wrappedUpdateComment = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      const commentId = matchRunId(url.pathname, "/comments/");
      if (!commentId) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return comments.handleUpdateComment(req, commentId, ctx);
    }),
  );
  const wrappedDeleteComment = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      const commentId = matchRunId(url.pathname, "/comments/");
      if (!commentId) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return comments.handleDeleteComment(req, commentId, ctx);
    }),
  );

  const wrappedListPipelines = withErrorHandler(
    withAuth(async (req: Request, _ctx: AuthContext) => {
      const { createPipelinesHandlers } = await import("./routes/flow-pipelines.ts");
      return createPipelinesHandlers(deps.pool).handleListPipelines(req);
    }),
  );
  const wrappedGetPipeline = withErrorHandler(
    withAuth(async (req: Request, _ctx: AuthContext) => {
      const url = new URL(req.url);
      const slug = matchRunId(url.pathname, "/flows/pipelines/");
      if (!slug) {
        return new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      const { createPipelinesHandlers } = await import("./routes/flow-pipelines.ts");
      const pipelines = createPipelinesHandlers(deps.pool);
      return pipelines.handleGetPipeline(req, slug);
    }),
  );
  const wrappedUpdatePipeline = withErrorHandler(
    withAuth(async (req: Request, _ctx: AuthContext) => {
      const url = new URL(req.url);
      const slug = matchRunId(url.pathname, "/flows/pipelines/");
      if (!slug) {
        return new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      const { createPipelinesHandlers } = await import("./routes/flow-pipelines.ts");
      const pipelines = createPipelinesHandlers(deps.pool);
      return pipelines.handleUpdatePipeline(req, slug);
    }),
  );

  // Flow roles + prompts handlers (all require auth — internal config)
  const wrappedListRoles = withErrorHandler(
    withAuth(async (req: Request, _ctx: AuthContext) => {
      const { createFlowRolesHandlers } = await import("./routes/flow-roles.ts");
      return createFlowRolesHandlers(deps.pool).handleListRoles(req);
    }),
  );
  const wrappedGetMeta = withErrorHandler(
    withAuth(async (req: Request, _ctx: AuthContext) => {
      const { createFlowRolesHandlers } = await import("./routes/flow-roles.ts");
      return createFlowRolesHandlers(deps.pool).handleGetMeta(req);
    }),
  );
  const wrappedGetRole = withErrorHandler(
    withAuth(async (req: Request, _ctx: AuthContext) => {
      const url = new URL(req.url);
      const slug = matchRunId(url.pathname, "/flows/roles/");
      if (!slug) {
        return new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      const { createFlowRolesHandlers } = await import("./routes/flow-roles.ts");
      const flowRoles = createFlowRolesHandlers(deps.pool);
      return flowRoles.handleGetRole(req, slug);
    }),
  );
  const wrappedUpdateRole = withErrorHandler(
    withAuth(async (req: Request, _ctx: AuthContext) => {
      const url = new URL(req.url);
      const slug = matchRunId(url.pathname, "/flows/roles/");
      if (!slug) {
        return new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      const { createFlowRolesHandlers } = await import("./routes/flow-roles.ts");
      const flowRoles = createFlowRolesHandlers(deps.pool);
      return flowRoles.handleUpdateRole(req, slug);
    }),
  );
  const wrappedTestRole = withErrorHandler(
    withAuth(async (req: Request, _ctx: AuthContext) => {
      const url = new URL(req.url);
      const slug = matchRunId(url.pathname, "/flows/roles/", "/test");
      if (!slug) {
        return new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      const { createFlowRolesHandlers } = await import("./routes/flow-roles.ts");
      const flowRoles = createFlowRolesHandlers(deps.pool);
      return flowRoles.handleTestRole(req, slug);
    }),
  );
  const wrappedGetPrompt = withErrorHandler(
    withAuth(async (req: Request, _ctx: AuthContext) => {
      const url = new URL(req.url);
      const slug = matchRunId(url.pathname, "/flows/prompts/");
      if (!slug) {
        return new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      const { createFlowRolesHandlers } = await import("./routes/flow-roles.ts");
      const flowRoles = createFlowRolesHandlers(deps.pool);
      return flowRoles.handleGetPrompt(req, slug);
    }),
  );
  const wrappedUpdatePrompt = withErrorHandler(
    withAuth(async (req: Request, _ctx: AuthContext) => {
      const url = new URL(req.url);
      const slug = matchRunId(url.pathname, "/flows/prompts/");
      if (!slug) {
        return new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      const { createFlowRolesHandlers } = await import("./routes/flow-roles.ts");
      const flowRoles = createFlowRolesHandlers(deps.pool);
      return flowRoles.handleUpdatePrompt(req, slug);
    }),
  );
  const wrappedDeletePrompt = withErrorHandler(
    withAuth(async (req: Request, _ctx: AuthContext) => {
      const url = new URL(req.url);
      const slug = matchRunId(url.pathname, "/flows/prompts/");
      if (!slug) {
        return new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      const { createFlowRolesHandlers } = await import("./routes/flow-roles.ts");
      const flowRoles = createFlowRolesHandlers(deps.pool);
      return flowRoles.handleDeletePrompt(req, slug);
    }),
  );

  // Task CRUD handlers
  const taskStore = createTaskStore(deps.pool);
  // The Marketplace config, read once for every route family below; null when it is not configured.
  const marketplaceConfig = loadMarketplaceConfig();
  // Ad conversions for new accounts (sign-up routes): ChatGPT Ads (null without the bundle) and LinkedIn.
  const openAiAdsConfig = loadOpenAiAdsConfig(process.env, serverConfig.publicAppUrl);
  const adConversionsConfig = loadAdConversionsConfig(process.env);
  // Which Studio user is which Marketplace talent (null when the Marketplace is not configured), and its routes.
  const marketplace = createServerMarketplace({
    pool: deps.pool,
    taskStore,
    withAuth,
    projectEventBus: deps.projectEventBus,
    redis: deps.redis,
    billingReconciler: deps.billingReconciler,
    teamBillingReconciler: deps.teamBillingReconciler,
    syncIncludedSeats: deps.syncIncludedSeats,
    browser: deps.browser?.runtime.service ?? null,
    placePersonTaskStatus: createPersonTaskStatusPlacer({ ...deps, withAuth }),
  });
  const tasks = createTasksHandlers(
    taskStore,
    deps.pool,
    {
      beginTaskDrain: deps.agentInterruptRegistry?.beginTaskDrain.bind(deps.agentInterruptRegistry),
      publishSessionStop: (sessionId) => publishAgentStop(deps.redis, sessionId),
      stopTaskAppRuntime: (input) =>
        stopTaskAppRuntime(input, {
          manager: defaultAgentDevServerManager,
          runtimeServersEnabled: deps.runtimeServersEnabled,
          runtimeServerStore: deps.runtimeServerStore,
          runtimeTokenStore: deps.runtimeTokenStore,
          runtimeRunnerTransport: deps.runtimeRunnerTransport,
        }),
    },
    { renameHumanTask: marketplace.renameHumanTask, wakeProjectRuntime: deps.wakeProjectRuntime },
  );
  const wrappedCreateTask = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => tasks.handleCreateTask(req, ctx)),
  );
  const wrappedListTasks = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => tasks.handleListTasks(req, ctx)),
  );
  const wrappedGetTask = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      const taskId = matchRunId(url.pathname, "/tasks/");
      if (!taskId) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return tasks.handleGetTask(req, taskId, ctx);
    }),
  );
  const wrappedUpdateTask = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      const taskId = matchRunId(url.pathname, "/tasks/");
      if (!taskId) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return tasks.handleUpdateTask(req, taskId, ctx);
    }),
  );
  const wrappedDeleteTask = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      const taskId = matchRunId(url.pathname, "/tasks/");
      if (!taskId) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return tasks.handleDeleteTask(req, taskId, ctx);
    }),
  );
  const wrappedDuplicateTask = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      const taskId = matchRunId(url.pathname, "/tasks/", "/duplicate");
      if (!taskId) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return tasks.handleDuplicateTask(req, taskId, ctx);
    }),
  );
  const {
    taskReadReceiptPreAuthRateLimiter,
    wrappedMarkTaskReadReceipt,
    wrappedMarkManyTaskReadReceipts,
    wrappedClearTaskReadReceipt,
    wrappedArchiveTask,
    wrappedUnarchiveTask,
    wrappedUpdateTaskNotificationFollow,
    wrappedUpdateTaskPin,
  } = createServerTaskNotificationHandlers({
    pool: deps.pool,
    redis: deps.redis,
    withAuth,
    humanArchive: marketplace.humanArchive,
  });
  const {
    wrappedGetPushConfig,
    wrappedCreatePushSubscription,
    wrappedDeletePushSubscription,
    wrappedCreateNativePushToken,
    wrappedDeleteNativePushToken,
  } = createPushRouteHandlers({
    pool: deps.pool,
    redis: deps.redis,
    webPushConfig: deps.webPushConfig ?? serverConfig.webPush,
    withAuth,
    withErrorHandler,
  });

  const { healthHandler, readyHandler, metricsHandler, queueStatsHandler } = createServerOperationalHandlers({
    ...deps,
    withAuth,
  });

  // Gallery routes — public, auth and admin. Wiring lives in
  // routes/gallery-wiring.ts so server.ts does not grow a wrapper block every
  // time Gallery gains an endpoint.
  const galleryRouteHandlers = createGalleryRouteHandlers({
    pool: deps.pool,
    agentCwd: v2AgentCwd,
    withAuth,
    withOptionalAuth,
    withErrorHandler,
  });

  const wrappedFileUsage = withErrorHandler(
    withAuth(async (req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      const usageRunId = matchRunId(url.pathname, "/runs/", "/file-usage");
      if (!usageRunId) {
        return new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      const { createFileUsageHandler } = await import("./routes/file-usage.ts");
      const fileUsageRawHandler = createFileUsageHandler(deps.pool);
      return fileUsageRawHandler(req, usageRunId, ctx);
    }),
  );
  const preAuthMutationLimiters = createPreAuthMutationLimiters(deps.redis, taskReadReceiptPreAuthRateLimiter);
  // Chunk bodies are intentionally exempt from the generic mutation limiter.
  // Authenticated per-user admission runs after auth's DB lookup but before
  // the chunk handler reads the body or performs session/storage work.
  const uploadChunkPutRateLimiter = createRateLimiter(deps.redis, {
    maxRequests: uploadChunkAdmissionLimit({
      maxActiveUploads: MAX_ACTIVE_UPLOADS_PER_USER,
      maxUploadBytes: loadProjectsConfig().maxUploadBytes,
      chunkBytes: UPLOAD_CHUNK_BYTES,
    }),
    windowSec: 60,
    prefix: "rl:upload-chunk-put:",
  });

  // Scheduled runs (user-facing + admin). Mounted only when the scheduling
  // store is wired (main.ts always wires it; tests opt in).
  const scheduledRuns = deps.schedulingService
    ? createScheduledRunHandlers(deps.schedulingService, deps.pool, deps.scheduledRunFire)
    : null;
  const sched = scheduledRuns && {
    create: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => scheduledRuns.handleCreate(req, ctx))),
    list: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => scheduledRuns.handleList(req, ctx))),
    get: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => scheduledRuns.handleGet(req, ctx))),
    patch: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => scheduledRuns.handlePatch(req, ctx))),
    del: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => scheduledRuns.handleDelete(req, ctx))),
    pause: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => scheduledRuns.handlePause(req, ctx))),
    resume: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => scheduledRuns.handleResume(req, ctx))),
    runNow: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => scheduledRuns.handleRunNow(req, ctx))),
    executions: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => scheduledRuns.handleListExecutions(req, ctx)),
    ),
  };
  const adminScheduledRuns = deps.schedulingService ? createAdminScheduledRunHandlers(deps.schedulingService) : null;
  const adminSched = adminScheduledRuns && {
    list: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => adminScheduledRuns.handleListAll(req, ctx))),
    executions: withErrorHandler(
      withAuth((req: Request, ctx: AuthContext) => adminScheduledRuns.handleListExecutions(req, ctx)),
    ),
  };

  const adminUsage = createAdminUsageHandlers(deps.pool);
  const wrappedUsageSummary = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminUsage.handleGetSummary(req, ctx)),
  );
  const wrappedUsageByUser = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminUsage.handleGetByUser(req, ctx)),
  );
  const wrappedUsageTeamProfitability = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminUsage.handleGetTeamProfitability(req, ctx)),
  );
  const wrappedUsageRetentionCohorts = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminUsage.handleGetRetentionCohorts(req, ctx)),
  );
  const wrappedUsageByModel = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminUsage.handleGetByModel(req, ctx)),
  );
  const wrappedUsageByRole = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminUsage.handleGetByRole(req, ctx)),
  );
  const wrappedUsageByTask = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminUsage.handleGetByTask(req, ctx)),
  );
  const wrappedUsageDaily = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminUsage.handleGetDaily(req, ctx)),
  );
  const wrappedUsageCacheStats = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminUsage.handleGetCacheStats(req, ctx)),
  );
  const wrappedUsageRun = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      const runId = matchRunId(url.pathname, "/admin/usage/runs/");
      if (!runId) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return adminUsage.handleGetRunUsage(req, ctx, runId);
    }),
  );
  // Path routing (plain usage vs /broker drill-down) is owned by admin-usage.ts.
  const wrappedUsageUser = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminUsage.routeUserUsagePath(req, ctx, new URL(req.url).pathname)),
  );

  // Admin: Feature 09 consistency metrics dashboard (§1.8).
  const adminConsistency = createAdminConsistencyHandlers(deps.pool);
  const wrappedConsistencyBrandFailRate = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminConsistency.handleGetBrandFailRate(req, ctx)),
  );
  const wrappedConsistencyLogoViolations = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminConsistency.handleGetLogoViolations(req, ctx)),
  );
  const wrappedConsistencyFileUsage = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminConsistency.handleGetFileUsage(req, ctx)),
  );
  const wrappedConsistencyFactRatio = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminConsistency.handleGetFactRatio(req, ctx)),
  );

  // Admin: User Management
  const adminUsers = createAdminUsersHandlers(deps.pool, deps.billingService);
  const wrappedAdminGetUser = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      const userId = matchRunId(url.pathname, "/admin/users/");
      if (!userId) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return adminUsers.handleGetUser(req, ctx, userId);
    }),
  );
  const wrappedAdminUpdateUserRole = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      const userId = matchRunId(url.pathname, "/admin/users/", "/role");
      if (!userId) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return adminUsers.handleUpdateRole(req, ctx, userId);
    }),
  );

  const wrappedAdminUpdateUser = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      const userId = matchRunId(url.pathname, "/admin/users/");
      if (!userId) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return adminUsers.handleUpdateUser(req, ctx, userId);
    }),
  );

  const wrappedAdminGrantCredits = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      const userId = matchRunId(url.pathname, "/admin/users/", "/credits");
      if (!userId) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return adminUsers.handleGrantCredits(req, ctx, userId);
    }),
  );

  const wrappedAdminImpersonateUser = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      const userId = matchRunId(url.pathname, "/admin/users/", "/impersonate");
      if (!userId) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return adminUsers.handleImpersonateUser(req, ctx, userId);
    }),
  );

  const {
    wrappedAdminErrorSummary,
    wrappedAdminErrorRuns,
    wrappedAdminErrorDaily,
    wrappedAdminChatHealth,
    wrappedAdminFactorySnapshot,
  } = createServerAdminObservabilityHandlers({ ...deps, withAuth });

  // Admin: Comments Overview
  const adminComments = createAdminCommentsHandlers(deps.pool);
  const wrappedAdminCommentsSummary = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminComments.handleGetSummary(req, ctx)),
  );
  const wrappedAdminCommentsList = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminComments.handleGetComments(req, ctx)),
  );
  const wrappedAdminCommentsDaily = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminComments.handleGetDaily(req, ctx)),
  );

  // Admin: Sessions Monitor
  const adminSessions = createAdminSessionsHandlers(deps.pool);
  const wrappedAdminListSessions = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminSessions.handleListSessions(req, ctx)),
  );
  const wrappedAdminSessionStats = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => adminSessions.handleGetStats(req, ctx)),
  );
  const wrappedAdminDeleteSession = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      const sessionId = matchRunId(url.pathname, "/admin/sessions/");
      if (!sessionId) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return adminSessions.handleDeleteSession(req, ctx, sessionId);
    }),
  );

  const projectsRoutes = createProjectsRoutesComposition(deps, serverConfig, taskStore);
  const wrappedListProjects = withErrorHandler(withAuth(projectsRoutes.listProjects));
  const wrappedCreateProject = withErrorHandler(withAuth(projectsRoutes.createProject));
  const wrappedGetProject = withErrorHandler(withAuth(projectsRoutes.getProject));
  const wrappedUpdateWorkspaceRollout = withErrorHandler(withAuth(projectsRoutes.updateWorkspaceRollout));
  const wrappedUpdateProject = withErrorHandler(withAuth(projectsRoutes.updateProject));
  const wrappedDeleteProject = withErrorHandler(withAuth(projectsRoutes.deleteProject));
  const wrappedListProjectTasks = withErrorHandler(withAuth(projectsRoutes.listProjectTasks));
  const wrappedListProjectCollaborators = withErrorHandler(withAuth(projectsRoutes.listCollaborators));
  const wrappedAddProjectCollaborator = withErrorHandler(withAuth(projectsRoutes.addCollaborator));
  const wrappedUpdateProjectCollaborator = withErrorHandler(withAuth(projectsRoutes.updateCollaborator));
  const wrappedDeleteProjectCollaborator = withErrorHandler(withAuth(projectsRoutes.deleteCollaborator));
  const wrappedGetProjectActivity = withErrorHandler(withAuth(projectsRoutes.getActivity));
  const projectFavoriteRoutes = createProjectFavoriteRoutes(deps.pool);
  const wrappedFavoriteProject = withErrorHandler(withAuth(projectFavoriteRoutes.favoriteProject));
  const wrappedUnfavoriteProject = withErrorHandler(withAuth(projectFavoriteRoutes.unfavoriteProject));
  const wrappedImportProjectFavorites = withErrorHandler(withAuth(projectFavoriteRoutes.importFavorites));
  const sidebarNavigationRoutes = createSidebarNavigationRoutes(deps.pool);
  const wrappedListSidebarNavigation = withErrorHandler(withAuth(sidebarNavigationRoutes.list));
  const wrappedListSidebarProjectChats = withErrorHandler(withAuth(sidebarNavigationRoutes.listProjectChats));
  const wrappedSearchSidebarNavigation = withErrorHandler(withAuth(sidebarNavigationRoutes.search));

  const foldersRoutes = createFoldersRoutes(deps.pool);
  const wrappedListFolders = withErrorHandler(withAuth(foldersRoutes.listFolders));
  const wrappedCreateFolder = withErrorHandler(withAuth(foldersRoutes.createFolder));
  const wrappedUpdateFolder = withErrorHandler(withAuth(foldersRoutes.updateFolder));
  const wrappedDeleteFolder = withErrorHandler(withAuth(foldersRoutes.deleteFolder));
  const wrappedRestoreFolder = withErrorHandler(withAuth(foldersRoutes.restoreFolder));

  const importsHandlers = createImportsHandlers(deps.pool);
  const wrappedListImports = withErrorHandler(withAuth(importsHandlers.listImports));
  const wrappedCreateImport = withErrorHandler(withAuth(importsHandlers.createImport));
  const wrappedDeleteImport = withErrorHandler(withAuth(importsHandlers.deleteImport));

  const importUploadsHandlers = createImportUploadsHandlers(deps.pool);
  const wrappedImportUploadInit = withErrorHandler(withAuth(importUploadsHandlers.uploadInit));
  const wrappedImportUploadStream = withErrorHandler(withAuth(importUploadsHandlers.streamUpload));
  const wrappedImportUploadComplete = withErrorHandler(withAuth(importUploadsHandlers.uploadComplete));

  const messagesRoutes = createMessagesRoutes(deps.pool);
  const wrappedListMessages = withErrorHandler(withAuth(messagesRoutes.listMessages));
  const wrappedCreateMessage = withErrorHandler(withAuth(messagesRoutes.createMessage));

  const filesRoutes = createFilesRoutes(deps.pool);
  const filesArchiveRoutes = createFilesArchiveRoutes(deps.pool);
  const wrappedListFiles = withErrorHandler(withAuth(filesRoutes.listFiles));
  const wrappedProjectStorageUsage = withErrorHandler(withAuth(filesRoutes.storageUsage));
  const wrappedUploadInit = withErrorHandler(withAuth(filesRoutes.uploadInit));
  const wrappedUploadChunk = withErrorHandler(
    withAuth(withAuthenticatedUploadChunkAdmission(uploadChunkPutRateLimiter, filesRoutes.uploadChunk)),
  );
  const wrappedUploadChunkComplete = withErrorHandler(withAuth(filesRoutes.uploadChunkComplete));
  const wrappedUploadChunkStatus = withErrorHandler(withAuth(filesRoutes.uploadChunkStatus));
  const wrappedUploadChunkCancel = withErrorHandler(withAuth(filesRoutes.uploadChunkCancel));
  const wrappedGetFile = withErrorHandler(withAuth(filesRoutes.getFile));
  const wrappedUpdateFile = withErrorHandler(withAuth(filesRoutes.updateFile));
  const wrappedDeleteFile = withErrorHandler(withAuth(filesRoutes.deleteFile));
  const wrappedRestoreFile = withErrorHandler(withAuth(filesRoutes.restoreFile));
  const wrappedDownloadFile = withErrorHandler(withAuth(filesRoutes.download));
  const wrappedArchiveProjectFiles = withErrorHandler(withAuth(filesArchiveRoutes.archive));
  const wrappedStreamFile = withErrorHandler(withAuth(filesRoutes.stream));
  const wrappedTextSave = withErrorHandler(withAuth(filesRoutes.textSave));
  const wrappedListFileVersions = withErrorHandler(withAuth(filesRoutes.listVersions));
  const wrappedFileVersionContent = withErrorHandler(withAuth(filesRoutes.versionContent));

  const sitesRoutes = createSitesRoutes(deps.pool, { customHostnames: deps.customHostnames ?? null });
  const wrappedAccessPlatformSite = withErrorHandler(withOptionalAuth(sitesRoutes.accessPlatformSite));
  const wrappedListSites = withErrorHandler(withAuth(sitesRoutes.listSites));
  const wrappedCreateSite = withErrorHandler(withAuth(sitesRoutes.createSite));
  const wrappedGetSite = withErrorHandler(withAuth(sitesRoutes.getSite));
  const wrappedUpdateSite = withErrorHandler(withAuth(sitesRoutes.updateSite));
  const wrappedListSitePages = withErrorHandler(withAuth(sitesRoutes.listPages));
  const wrappedCreateSitePage = withErrorHandler(withAuth(sitesRoutes.createPage));
  const wrappedUpdateSitePageSource = withErrorHandler(withAuth(sitesRoutes.updatePageSource));
  const wrappedListSiteDomains = withErrorHandler(withAuth(sitesRoutes.listDomains));
  const wrappedUpdateSiteSubdomain = withErrorHandler(withAuth(sitesRoutes.updateFreeSubdomain));
  const wrappedAddSiteDomain = withErrorHandler(withAuth(sitesRoutes.addCustomDomain));
  const wrappedVerifySiteDomain = withErrorHandler(withAuth(sitesRoutes.verifyCustomDomain));
  const wrappedSetPrimarySiteDomain = withErrorHandler(withAuth(sitesRoutes.setPrimaryDomain));
  const wrappedDeleteSiteDomain = withErrorHandler(withAuth(sitesRoutes.deleteCustomDomain));
  const wrappedListSitePublishes = withErrorHandler(withAuth(sitesRoutes.listPublishes));
  const wrappedPublishSite = withErrorHandler(withAuth(sitesRoutes.publishSite));
  const wrappedRollbackSitePublish = withErrorHandler(withAuth(sitesRoutes.rollbackPublish));

  const linksRoutes = createLinksRoutes({ pool: deps.pool, redis: deps.redis });
  const wrappedCreateLink = withErrorHandler(withAuth(linksRoutes.createLink));
  const wrappedRefreshLink = withErrorHandler(withAuth(linksRoutes.refreshLink));

  // Figma integration — adds Figma URL references to project files (kind='link',
  // metadata.source='figma'); REST extraction uses the Figma OAuth connection.
  const figmaRoutes = createFigmaRoutes(deps.pool);
  const wrappedAddFigmaFile = withErrorHandler(withAuth(figmaRoutes.addFigmaFile));
  const wrappedListFigmaFrames = withErrorHandler(withAuth(figmaRoutes.listFigmaFrames));
  const wrappedRefreshFigmaFile = withErrorHandler(withAuth(figmaRoutes.refreshFigmaFile));
  const wrappedGetFigmaFramePreview = withErrorHandler(withAuth(figmaRoutes.getFramePreview));

  // Figma OAuth 2.0 — per-user tokens. The callback is authenticated so the
  // state can be checked against the signed-in user who started the flow.
  const figmaOAuthRoutes = createFigmaOAuthRoutes({ pool: deps.pool, redis: deps.redis });
  const wrappedFigmaOAuthStart = withErrorHandler(withAuth(figmaOAuthRoutes.startOAuth));
  const wrappedFigmaOAuthCallback = withErrorHandler(withAuth(figmaOAuthRoutes.oauthCallback));
  const wrappedFigmaOAuthStatus = withErrorHandler(withAuth(figmaOAuthRoutes.getOAuthStatus));
  const wrappedFigmaOAuthDisconnect = withErrorHandler(withAuth(figmaOAuthRoutes.disconnectOAuth));

  const designMdRoutes = createDesignMdRoutes({ pool: deps.pool, redis: deps.redis });
  const wrappedGetProjectDesignMd = withErrorHandler(withAuth(designMdRoutes.getProjectDesignMd));
  const wrappedPutProjectDesignMd = withErrorHandler(withAuth(designMdRoutes.putProjectDesignMd));
  const wrappedCreateProjectDesignMdFromUrl = withErrorHandler(withAuth(designMdRoutes.createProjectDesignMdFromUrl));
  const wrappedGetTeamDesignMd = withErrorHandler(withAuth(designMdRoutes.getTeamDesignMd));
  const wrappedPutTeamDesignMd = withErrorHandler(withAuth(designMdRoutes.putTeamDesignMd));

  const urlImportsRoutes = createUrlImportsRoutes({ pool: deps.pool });
  const wrappedListProjectUrlImports = withErrorHandler(withAuth(urlImportsRoutes.listProjectUrlImports));

  const skillsRouteScope = createServerSkillsHandlers({ pool: deps.pool, withAuth, withOptionalAuth });

  const customMcpProbeRateLimiter = createRateLimiter(deps.redis, {
    maxRequests: 20,
    windowSec: 60,
    prefix: "rl:mcp:",
  });
  const mcpRoutes = createMcpRoutes({
    pool: deps.pool,
    // Registration probes a caller-supplied host, so cap it per user.
    customServerRateLimiter: customMcpProbeRateLimiter,
  });
  const mcpOAuthRoutes = createMcpOAuthRoutes({ pool: deps.pool });
  const customMcpOAuthRoutes = createCustomMcpOAuthRoutes({
    pool: deps.pool,
    redis: deps.redis,
    publicAppUrl: process.env.PUBLIC_APP_URL ?? "",
    rateLimiter: customMcpProbeRateLimiter,
  });
  const wrappedListMcpServers = withErrorHandler(withAuth(mcpRoutes.listServers));
  const wrappedCreateMcpServer = withErrorHandler(withAuth(mcpRoutes.createCustomServer));
  const wrappedUpdateMcpServer = withErrorHandler(withAuth(mcpRoutes.updateCustomServer));
  const wrappedDeleteMcpServer = withErrorHandler(withAuth(mcpRoutes.deleteCustomServer));
  const wrappedGetMcpServer = withErrorHandler(withAuth(mcpRoutes.getServer));
  const wrappedInstallMcpServer = withErrorHandler(withAuth(mcpRoutes.installServer));
  const wrappedListMcpInstallations = withErrorHandler(withAuth(mcpRoutes.listInstallations));
  const wrappedTestMcpInstallation = withErrorHandler(withAuth(mcpRoutes.testInstallation));
  const wrappedPutMcpSecret = withErrorHandler(withAuth(mcpRoutes.putSecret));
  const wrappedDeleteMcpSecret = withErrorHandler(withAuth(mcpRoutes.deleteSecret));
  const wrappedBindMcpInstallation = withErrorHandler(withAuth(mcpRoutes.bindInstallation));
  const wrappedUnbindMcpInstallation = withErrorHandler(withAuth(mcpRoutes.unbindInstallation));
  const wrappedGetMcpAvailability = withErrorHandler(withAuth(mcpRoutes.getAvailability));
  const wrappedMcpOAuthStart = withErrorHandler(withAuth(mcpOAuthRoutes.startOAuth));
  const wrappedMcpOAuthCallback = withErrorHandler(withAuth(mcpOAuthRoutes.oauthCallback));
  const wrappedCustomMcpOAuthStart = withErrorHandler(withAuth(customMcpOAuthRoutes.start));

  // Project-scoped SSE — only mounted when the bus is wired (main.ts).
  // When absent (test harness without Redis pub/sub) we still register the
  // route but it returns 503 instead of pretending to subscribe.
  const wrappedProjectEventsSseHandler = deps.projectEventBus
    ? withErrorHandler(withAuth(createProjectEventsSseHandler(deps.pool, deps.projectEventBus, userSseConnections)))
    : null;

  const consistencyAssetsRoutes = createConsistencyAssetsRoutes(deps.pool);
  const wrappedListConsistencyAssets = withErrorHandler(withAuth(consistencyAssetsRoutes.listAssets));
  const wrappedCreateConsistencyAsset = withErrorHandler(withAuth(consistencyAssetsRoutes.createAsset));
  const wrappedGetConsistencyAsset = withErrorHandler(withAuth(consistencyAssetsRoutes.getAsset));
  const wrappedUpdateConsistencyAsset = withErrorHandler(withAuth(consistencyAssetsRoutes.updateAsset));
  const wrappedPublishConsistencyAsset = withErrorHandler(withAuth(consistencyAssetsRoutes.publishAsset));
  const wrappedSetDefaultConsistencyAsset = withErrorHandler(withAuth(consistencyAssetsRoutes.setDefaultAsset));
  const wrappedCreateConsistencyAssetVersion = withErrorHandler(withAuth(consistencyAssetsRoutes.createVersion));
  const wrappedGetConsistencyAssetVersionBundle = withErrorHandler(withAuth(consistencyAssetsRoutes.getVersionBundle));
  const wrappedGetConsistencyAssetUsage = withErrorHandler(withAuth(consistencyAssetsRoutes.getUsage));

  const consistencyFactsRoutes = createConsistencyFactsRoutes(deps.pool);
  const wrappedListConsistencyFacts = withErrorHandler(withAuth(consistencyFactsRoutes.listFacts));
  const wrappedCreateConsistencyFact = withErrorHandler(withAuth(consistencyFactsRoutes.createFact));
  const wrappedReviewConsistencyFact = withErrorHandler(withAuth(consistencyFactsRoutes.reviewFact));

  const forumRoutes = createForumHandlers(deps.pool);
  const wrappedListForumPosts = withErrorHandler(withAuth(forumRoutes.handleListPosts));
  const wrappedCreateForumPost = withErrorHandler(withAuth(forumRoutes.handleCreatePost));
  const wrappedUpdateForumPost = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const postId = matchRunId(new URL(req.url).pathname, "/forum/posts/");
      if (!postId) return notFoundJson();
      return forumRoutes.handleUpdatePost(req, ctx, postId);
    }),
  );
  const wrappedUpdateForumPostStatus = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const postId = matchRunId(new URL(req.url).pathname, "/forum/posts/", "/status");
      if (!postId) return notFoundJson();
      return forumRoutes.handleUpdatePostStatus(req, ctx, postId);
    }),
  );
  const wrappedDeleteForumPost = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const postId = matchRunId(new URL(req.url).pathname, "/forum/posts/");
      if (!postId) return notFoundJson();
      return forumRoutes.handleDeletePost(req, ctx, postId);
    }),
  );
  const wrappedCreateForumComment = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const postId = matchRunId(new URL(req.url).pathname, "/forum/posts/", "/comments");
      if (!postId) return notFoundJson();
      return forumRoutes.handleCreateComment(req, ctx, postId);
    }),
  );
  const wrappedUpdateForumComment = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const commentId = matchRunId(new URL(req.url).pathname, "/forum/comments/");
      if (!commentId) return notFoundJson();
      return forumRoutes.handleUpdateComment(req, ctx, commentId);
    }),
  );
  const wrappedDeleteForumComment = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const commentId = matchRunId(new URL(req.url).pathname, "/forum/comments/");
      if (!commentId) return notFoundJson();
      return forumRoutes.handleDeleteComment(req, ctx, commentId);
    }),
  );
  const wrappedUpvoteForumPost = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const postId = matchRunId(new URL(req.url).pathname, "/forum/posts/", "/upvote");
      if (!postId) return notFoundJson();
      return forumRoutes.handleUpvote(req, ctx, postId);
    }),
  );
  const wrappedRemoveForumUpvote = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const postId = matchRunId(new URL(req.url).pathname, "/forum/posts/", "/upvote");
      if (!postId) return notFoundJson();
      return forumRoutes.handleRemoveUpvote(req, ctx, postId);
    }),
  );
  const wrappedUpvoteForumComment = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const commentId = matchRunId(new URL(req.url).pathname, "/forum/comments/", "/upvote");
      if (!commentId) return notFoundJson();
      return forumRoutes.handleUpvoteComment(req, ctx, commentId);
    }),
  );
  const wrappedRemoveForumCommentUpvote = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const commentId = matchRunId(new URL(req.url).pathname, "/forum/comments/", "/upvote");
      if (!commentId) return notFoundJson();
      return forumRoutes.handleRemoveCommentUpvote(req, ctx, commentId);
    }),
  );
  const wrappedUploadForumAttachment = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const postId = matchRunId(new URL(req.url).pathname, "/forum/posts/", "/attachments");
      if (!postId) return notFoundJson();
      return forumRoutes.handleUploadAttachment(req, ctx, postId);
    }),
  );
  const wrappedUploadForumCommentAttachment = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const commentId = matchRunId(new URL(req.url).pathname, "/forum/comments/", "/attachments");
      if (!commentId) return notFoundJson();
      return forumRoutes.handleUploadCommentAttachment(req, ctx, commentId);
    }),
  );
  const wrappedDownloadForumAttachment = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const attachmentId = matchRunId(new URL(req.url).pathname, "/forum/attachments/", "/download");
      if (!attachmentId) return notFoundJson();
      return forumRoutes.handleDownloadAttachment(req, ctx, attachmentId);
    }),
  );

  const projectFileSemanticsRoutes = createProjectFileSemanticsRoutes(deps.pool);
  const wrappedGetProjectFileSemantics = withErrorHandler(withAuth(projectFileSemanticsRoutes.getSemantics));
  const wrappedPutProjectFileSemantics = withErrorHandler(withAuth(projectFileSemanticsRoutes.putSemantics));
  const wrappedDeleteProjectFileSemantics = withErrorHandler(withAuth(projectFileSemanticsRoutes.deleteSemantics));
  const wrappedListClassifiedFiles = withErrorHandler(withAuth(projectFileSemanticsRoutes.listClassifiedFiles));

  const canvasItemsRoutes = createCanvasItemsRoutes(deps.pool);
  const wrappedListCanvasItems = withErrorHandler(withAuth(canvasItemsRoutes.listItems));
  const wrappedPinCanvasItem = withErrorHandler(withAuth(canvasItemsRoutes.pinItem));
  const wrappedPatchCanvasItem = withErrorHandler(withAuth(canvasItemsRoutes.patchItem));
  const wrappedUnpinCanvasItem = withErrorHandler(withAuth(canvasItemsRoutes.unpinItem));

  const auth = createAuthHandlers(deps.pool, deps.redis, {
    internalAdmissionMode: serverConfig.internalAdmissionMode,
    recheckTalentLink: marketplace.talentIdentity?.sync.recheckUser,
    syncIncludedSeats: deps.syncIncludedSeats,
    installState: deps.installState,
    openAiAdsConfig,
    adConversionsConfig,
  });
  const wrappedGetAdmissionConfig = withErrorHandler(auth.handleAdmission);
  const wrappedRegister = withErrorHandler(auth.handleRegister);
  const wrappedInstall = withErrorHandler(auth.handleInstall);
  const wrappedSigninCode = withErrorHandler(auth.handleSigninCode);
  const wrappedSetCredentials = withErrorHandler(withAuth(auth.handleSetCredentials));
  const wrappedLogin = withErrorHandler(auth.handleLogin);
  const wrappedDevLoginAs = withErrorHandler(auth.handleDevLoginAs);
  const wrappedVerifyEmail = withErrorHandler(auth.handleVerifyEmail);
  const wrappedPasswordResetRequest = withErrorHandler(auth.handlePasswordResetRequest);
  const wrappedPasswordResetConfirm = withErrorHandler(auth.handlePasswordResetConfirm);
  const wrappedLogout = withErrorHandler(withAuth(auth.handleLogout));
  const wrappedGetMe = withErrorHandler(withAuth(auth.handleGetMe));
  const wrappedUpdateMe = withErrorHandler(withAuth(auth.handleUpdateMe));
  const maintenance = createServerBackgroundMaintenance(deps, userSseConnections);
  const {
    preview: wrappedAccountDeletionPreview,
    confirm: wrappedAccountDeletionConfirm,
    status: wrappedAccountDeletionStatus,
  } = maintenance.accountDeletion.routes;

  const personalConnections = createPersonalConnectionComposition(deps);

  const userAvatar = createUserAvatarHandlers(deps.pool);
  const wrappedUploadAvatar = withErrorHandler(withAuth(userAvatar.handleUploadAvatar));
  const wrappedDeleteAvatar = withErrorHandler(withAuth(userAvatar.handleDeleteAvatar));
  const onboarding = createOnboardingHandlers(deps.pool);
  const wrappedUpdateOnboarding = withErrorHandler(withAuth(onboarding.handleUpdateOnboarding));
  const wrappedGetAvatar = withErrorHandler(userAvatar.handleGetAvatar);

  // Public user profiles (name, avatar, AI activity, showcase). Reads use
  // optional auth so the owner can view a private profile / get the isOwner flag;
  // reorder requires auth and is owner-gated inside the handler.
  const userProfiles = createUserProfileHandlers(deps.pool);
  const memoryHandlers = createServerMemoryHandlers({
    pool: deps.pool,
    agentMessageQueue: deps.agentMessageQueue,
    withAuth,
  });
  const notFoundJson = () => Promise.resolve(jsonResponse({ error: "Not Found", code: "NOT_FOUND" }, 404));
  const wrappedGetProfile = withErrorHandler(
    withOptionalAuth((req: Request, ctx: AuthContext) => {
      const userId = new URL(req.url).pathname.match(PROFILE_ROUTE_PATH)?.[1];
      if (!userId) return notFoundJson();
      return userProfiles.handleGetProfile(req, ctx, userId);
    }),
  );
  const wrappedGetShowcase = withErrorHandler(
    withOptionalAuth((req: Request, ctx: AuthContext) => {
      const userId = new URL(req.url).pathname.match(SHOWCASE_ROUTE_PATH)?.[1];
      if (!userId) return notFoundJson();
      return userProfiles.handleGetShowcase(req, ctx, userId);
    }),
  );
  const wrappedReorderShowcase = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const userId = new URL(req.url).pathname.match(SHOWCASE_REORDER_ROUTE_PATH)?.[1];
      if (!userId) return notFoundJson();
      return userProfiles.handleReorderShowcase(req, ctx, userId);
    }),
  );

  const {
    wrappedCreateInvite,
    wrappedListInvites,
    wrappedRevokeInvite,
    wrappedValidateInvite,
    wrappedRegisterInvite,
    wrappedAcceptInvite,
  } = createServerInviteHandlers({
    pool: deps.pool,
    internalAdmissionMode: serverConfig.internalAdmissionMode,
    options: { syncIncludedSeats: deps.syncIncludedSeats, marketplaceConfig, openAiAdsConfig, adConversionsConfig },
    withAuth,
  });

  // Team handlers
  const teamHandlers = createTeamHandlers(deps.pool, deps.billingService);
  const wrappedListMembers = withErrorHandler(
    withAuth((req: Request, ctx: AuthContext) => {
      const url = new URL(req.url);
      // Support both /teams/members (uses ctx.teamId) and /teams/:teamId/members
      const teamId = url.pathname === "/teams/members" ? ctx.teamId : matchRunId(url.pathname, "/teams/", "/members");
      if (!teamId) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return teamHandlers.handleListMembers(req, ctx, teamId);
    }),
  );

  const billingRouteEntries = createBillingRouteEntries({
    ...deps,
    withAuth,
    talentTrialRateLimiter: createRateLimiter(deps.redis, {
      maxRequests: 10,
      windowSec: 60,
      prefix: "rl:talent-trial:",
    }),
  });
  const teamPlanRequestRouteEntries = createTeamPlanRequestRouteEntries({
    pool: deps.pool,
    emailSender: createEmailSenderFromEnv,
    withAuth,
  });
  const teamPlansRouteEntries = createTeamPlansRouteEntries({
    plans: deps.teamPlansService ?? null,
    withAuth,
  });
  // One marketplace billing snapshot, shared by the Admin dashboard and the admin profile.
  const marketplaceRevenue = marketplaceConfig
    ? createMarketplaceRevenueCache({ client: createMarketplaceRevenueClient(marketplaceConfig), pool: deps.pool })
    : null;
  const moduleRouteEntries = [
    ...buildAccountSafetyRouteEntries({ pool: deps.pool, withAuth }),
    ...createAgentMessageFeedbackRouteEntries({ pool: deps.pool, withAuth }),
    ...createAdminMarketplaceRouteEntries({
      ...deps,
      marketplaceConfig,
      withAuth,
      browser: deps.browser?.runtime.service,
      projectEventBus: deps.projectEventBus,
      stuckTaskSend: marketplace.stuckTaskSend,
    }),
    ...createAdminProfilesRouteEntries({
      pool: deps.pool,
      billingService: deps.billingService,
      marketplaceConfig,
      revenue: marketplaceRevenue,
      withAuth,
    }),
    ...createAdminUserTableRouteEntries({ pool: deps.pool, revenue: marketplaceRevenue, withAuth }),
    ...createServerAdminOperationsRouteEntries({
      pool: deps.pool,
      runtimeTurnLockPool: deps.runtimeTurnLockPool,
      retireCloudRunnerProjectRunners: deps.retireCloudRunnerProjectRunners,
      marketplaceConfig,
      stuckTaskSend: marketplace.stuckTaskSend,
      getProjectRuntimeMove: deps.projectRuntimeMove,
      stop: deps,
      protect: (handler) => withErrorHandler(withAuth(handler)),
    }),
    ...createAdminTeamsRouteEntries({
      pool: deps.pool,
      billingService: deps.billingService,
      teamPlanSwitch: deps.teamPlanSwitch,
      marketplaceConfig,
      withAuth,
    }),
    ...createTeamSettingsRouteEntries({
      notifyRemovedChatMember: createChatRemovalNotifier(deps.pool, deps.redis),
      pool: deps.pool,
      billingService: deps.billingService,
      internalAdmissionMode: serverConfig.internalAdmissionMode,
      scheduleMemberToFree: deps.scheduleMemberToFree,
      syncIncludedSeats: deps.syncIncludedSeats,
      withAuth,
    }),
    ...createSupportMessengerRouteEntries({
      pool: deps.pool,
      identitySecret: loadSupportMessengerIdentitySecret(process.env),
      withAuth,
    }),
    ...createAgentInterruptRouteEntries({ ...deps, withAuth }),
    ...createAgentTaskMoveRouteEntries({ ...deps, withAuth }),
    ...createTaskStartRouteEntries({ ...deps, withAuth }),
    ...createTeammateTaskRouteEntries({ ...deps, withAuth }),
    ...createTaskNoteRouteEntries({ ...deps, withAuth }),
    ...createMarketingVisitorRouteEntries({
      trackerApiUrl: marketplaceConfig?.apiBaseUrl ?? null,
      siteUrls: [serverConfig.publicAppUrl, marketplaceConfig?.webBaseUrl, marketplaceConfig?.apiBaseUrl],
      keepOpenAiAdsClicks: openAiAdsConfig !== null,
      keepLinkedInClicks: adConversionsConfig.linkedin !== null,
    }),
  ];

  // DigitalOcean runtime server add-on routes (logic lives in the sibling module).
  const runtime =
    deps.runtimeServerStore && deps.runtimeEventStore
      ? createRuntimeServerHandlers({
          pool: deps.pool,
          serverStore: deps.runtimeServerStore,
          eventStore: deps.runtimeEventStore,
          billingService: deps.runtimeBillingService,
          provisioningWorker: deps.runtimeProvisioningWorker,
          retireCloudRunnerServer: deps.retireCloudRunnerServer,
          provisioningEnabled: deps.runtimeServersEnabled ?? false,
          runtimeTokenStore: deps.runtimeTokenStore,
          runtimeTokenCache,
          runtimeRunnerTransport: deps.runtimeRunnerTransport,
          runtimeAppStatusTimeoutMs: deps.runtimeAppStatusTimeoutMs,
        })
      : null;
  const rt = runtime && {
    quote: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => runtime.handleQuote(req, ctx))),
    checkout: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => runtime.handleCheckout(req, ctx))),
    list: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => runtime.handleList(req, ctx))),
    get: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => runtime.handleGet(req, ctx))),
    events: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => runtime.handleEvents(req, ctx))),
    action: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => runtime.handleAction(req, ctx))),
    adminList: withErrorHandler(withAuth((req: Request, ctx: AuthContext) => runtime.handleAdminList(req, ctx))),
  };
  const runtimeRunner =
    deps.runtimeServerStore && deps.runtimeEventStore && deps.runtimeTokenStore
      ? createRuntimeRunnerHandlers({
          pool: deps.pool,
          serverStore: deps.runtimeServerStore,
          eventStore: deps.runtimeEventStore,
          tokenStore: deps.runtimeTokenStore,
          tunnelBroker: deps.runtimeRunnerTunnelBroker,
          retireCloudRunnerServer: deps.retireCloudRunnerServer,
          runnerProtocolLimiter: {
            verified: preAuthMutationLimiters.runnerProtocol,
            unverified: preAuthMutationLimiters.mutation,
          },
        })
      : null;
  const wrappedRuntimeRunnerHeartbeat =
    runtimeRunner !== null ? withErrorHandler((req: Request) => runtimeRunner.handleHeartbeat(req)) : null;
  const wrappedRuntimeRunnerVerify =
    runtimeRunner !== null ? withErrorHandler((req: Request) => runtimeRunner.handleVerify(req)) : null;
  const wrappedRuntimeRunnerBundle =
    runtimeRunner !== null ? withErrorHandler((req: Request) => runtimeRunner.handleBundle(req)) : null;
  const wrappedRuntimeRunnerMcpBundleSetRecovery =
    runtimeRunner !== null ? withErrorHandler((req: Request) => runtimeRunner.handleMcpBundleSetRecovery(req)) : null;
  const wrappedRuntimeRunnerTunnelPoll =
    runtimeRunner !== null ? withErrorHandler((req: Request) => runtimeRunner.handleTunnelPoll(req)) : null;
  const wrappedRuntimeRunnerTunnelComplete =
    runtimeRunner !== null ? withErrorHandler((req: Request) => runtimeRunner.handleTunnelComplete(req)) : null;
  const runtimePreview =
    deps.runtimeServerStore && deps.runtimeTokenStore
      ? createRuntimePreviewGatewayHandler({
          serverStore: deps.runtimeServerStore,
          tokenStore: deps.runtimeTokenStore,
          tunnelBroker: deps.runtimeRunnerPreviewTunnel,
        })
      : null;
  const wrappedRuntimePreview =
    runtimePreview !== null ? withErrorHandler((req: Request) => runtimePreview(req)) : null;
  // Host-based serving of a running project app on the project's public
  // domains (free subdomain / custom domain) — checked before the static
  // publish path in the fetch pipeline; returns null for everything else.
  const siteAppProxy =
    deps.runtimeServerStore && deps.runtimeTokenStore
      ? createSiteAppProxyHandler({
          pool: deps.pool,
          serverStore: deps.runtimeServerStore,
          tokenStore: deps.runtimeTokenStore,
          tokenCache: runtimeTokenCache,
          tunnelBroker: deps.runtimeRunnerPreviewTunnel,
        })
      : null;
  // Branded disposable app hosts are terminally claimed before static/domain
  // routing. Emission is deliberately default-off; even while off the suffix
  // remains owned and returns a bounded 503 instead of falling into Studio.
  const vercelAppDomainProxy = createVercelAppDomainProxyHandler({
    findByHost: vercelAppDomainStore.findByHost,
    admit: vercelAppDomainStore.admit,
    inspect: inspectAppRuntimeReceipt,
    enabled: serverConfig.vercelPublicAppGatewayEnabled,
    retire: vercelAppDomainStore.retire,
  });
  const wrappedRuntimeWebhook =
    deps.runtimeBillingService && deps.stripeRuntimeWebhookSecret
      ? withErrorHandler(
          createRuntimeBillingWebhookHandler(deps.runtimeBillingService, deps.stripeRuntimeWebhookSecret, deps.pool),
        )
      : null;
  const artifactRouteHandler: RouteEntry<AuthContext>["handler"] = (req) =>
    artifactHandlers.handle(
      req,
      req.method,
      new URL(req.url).pathname,
      createLogger("http", { request_id: req.headers.get("x-request-id") ?? "unknown" }),
    );

  const ogRouteHandler: RouteEntry<AuthContext>["handler"] = createOgRouteHandler(createOgDeps(deps.pool, v2AgentCwd));

  const routeEntries = buildServerRouteEntries({
    workItemDeps: deps,
    chatCoreDeps: deps,
    chatAgentDeps: deps,
    ...createConnectServerScope(
      deps,
      withAuth,
    ),
    ...createExploreServerScope(deps, { withAuth, withOptionalAuth }),
    ...createAgentConversationServerScope(deps, { withAuth }),
    ...galleryRouteHandlers,
    AVATAR_ROUTE_PATH,
    wrappedAccountDeletionPreview,
    wrappedAccountDeletionConfirm,
    wrappedAccountDeletionStatus,
    ogRouteHandler,
    adminSched,
    sched,
    rt,
    wrappedRuntimeWebhook,
    wrappedRuntimeRunnerHeartbeat,
    wrappedRuntimeRunnerVerify,
    wrappedRuntimeRunnerBundle,
    wrappedRuntimeRunnerMcpBundleSetRecovery,
    wrappedRuntimeRunnerTunnelPoll,
    wrappedRuntimeRunnerTunnelComplete,
    wrappedRuntimePreview,
    isRuntimePreviewPath,
    v2AgentMessageResetHandler,
    v2AgentCompactHandler,
    wrappedUnbindMcpInstallation,
    wrappedUsageRetentionCohorts,
    marketplaceRouteEntries: marketplace.routeEntries,
    wrappedListForumPosts,
    wrappedCreateForumPost,
    wrappedUpdateForumPost,
    wrappedUpdateForumPostStatus,
    wrappedDeleteForumPost,
    wrappedCreateForumComment,
    wrappedUpdateForumComment,
    wrappedDeleteForumComment,
    wrappedUpvoteForumPost,
    wrappedRemoveForumUpvote,
    wrappedUpvoteForumComment,
    wrappedRemoveForumCommentUpvote,
    wrappedUploadForumAttachment,
    wrappedUploadForumCommentAttachment,
    wrappedDownloadForumAttachment,
    wrappedListVideoProjects,
    wrappedPutProjectVideoComposition,
    wrappedPostProjectVideoExport,
    wrappedPostProjectVideoAsset,
    wrappedCreateVideoProject,
    wrappedGetOrCreateVideoAgentTask,
    wrappedGetVideoProject,
    wrappedUpdateVideoProject,
    wrappedDeleteVideoProject,
    wrappedSaveVideoProjectGraph,
    wrappedDraftStoryboardComposition,
    wrappedPreviewStoryboardComposition,
    wrappedApplyStoryboardComposition,
    wrappedGenerateVideoNode,
    wrappedCancelVideoJob,
    wrappedGetVideoJob,
    wrappedExportVideoProject,
    wrappedVideoProjectEvents,
    wrappedGetVideoAsset,
    wrappedDeleteVideoAsset,
    wrappedVideoImageUploadInit,
    wrappedVideoImageStreamUpload,
    wrappedVideoImageUploadComplete,
    wrappedSwapClip,
    wrappedCreateVideoComment,
    wrappedUpdateVideoComment,
    wrappedDeleteVideoComment,
    wrappedReviseScene,
    wrappedCreateProductConversionEvent,
    wrappedGetProfile,
    ...memoryHandlers,
    wrappedGetShowcase,
    wrappedMcpOAuthCallback,
    wrappedCustomMcpOAuthStart,
    wrappedMcpOAuthStart,
    wrappedReorderShowcase,
    wrappedUsageTeamProfitability,
    artifactRouteHandler,
    healthHandler,
    legacyCommentSendAsMessageHandler,
    legacyRoutes,
    metricsHandler,
    notFoundResponse,
    queueStatsHandler,
    readyHandler,
    rootResponse,
    v2AgentArtifactDiscoveryHandler,
    v2AgentCheckpointHandler,
    v2AgentCommentSendAsMessageHandler,
    v2AgentCommentsBatchSendHandler,
    v2AgentCommentsHandler,
    v2AgentCwdHandler,
    v2AgentDevServerHandler,
    v2AgentEventsSseHandler,
    v2SessionProjectHandler,
    v2AgentFileUsageHandler,
    v2GuestCommentsHandler,
    v2SessionCommentsHandler,
    v2AgentMessageHandler,
    v2HumanBriefMessageHandler,
    agentAudioTranscriptionHandler,
    v2AgentQuestionHandler,
    v2AgentPresentationExportHandler,
    v2AgentTaskSessionHandler,
    waitlistHandler,
    wrappedAcceptInvite,
    wrappedAccessPlatformSite,
    wrappedAddFigmaFile,
    wrappedAddProjectCollaborator,
    wrappedAddSiteDomain,
    wrappedAdminCommentsDaily,
    wrappedAdminCommentsList,
    wrappedAdminCommentsSummary,
    wrappedAdminChatHealth,
    wrappedAdminFactorySnapshot,
    wrappedAdminDeleteSession,
    wrappedAdminErrorDaily,
    wrappedAdminErrorRuns,
    wrappedAdminErrorSummary,
    wrappedAdminGetUser,
    wrappedAdminGrantCredits,
    wrappedAdminImpersonateUser,
    wrappedAdminListSessions,
    wrappedAdminSessionStats,
    wrappedAdminUpdateUser,
    wrappedAdminUpdateUserRole,
    ...briefPlannerScope,
    billingRouteEntries,
    teamPlanRequestRouteEntries,
    teamPlansRouteEntries,
    moduleRouteEntries,
    wrappedBindMcpInstallation,
    wrappedConsistencyBrandFailRate,
    wrappedConsistencyFactRatio,
    wrappedConsistencyFileUsage,
    wrappedConsistencyLogoViolations,
    wrappedCreateComment,
    wrappedCreateConsistencyAsset,
    wrappedCreateConsistencyAssetVersion,
    wrappedCreateConsistencyFact,
    wrappedCreateFolder,
    wrappedCreateImport,
    wrappedCreateInvite,
    wrappedCreateLink,
    wrappedCreateMessage,
    wrappedCreateProject,
    wrappedCreateProjectDesignMdFromUrl,
    wrappedCreateTask,
    wrappedCreateSite,
    wrappedDeleteAvatar,
    wrappedDeleteComment,
    wrappedDeleteFile,
    wrappedDeleteFolder,
    wrappedDeleteImport,
    wrappedDeleteMcpSecret,
    wrappedDeleteProject,
    wrappedDeleteProjectCollaborator,
    wrappedDeleteProjectFileSemantics,
    wrappedDeletePrompt,
    wrappedDeleteSiteDomain,
    wrappedDeleteTask,
    wrappedDownloadFile,
    wrappedArchiveProjectFiles,
    wrappedDuplicateTask,
    wrappedMarkTaskReadReceipt,
    wrappedMarkManyTaskReadReceipts,
    wrappedClearTaskReadReceipt,
    wrappedArchiveTask,
    wrappedUnarchiveTask,
    wrappedGetPushConfig,
    wrappedCreatePushSubscription,
    wrappedDeletePushSubscription,
    wrappedCreateNativePushToken,
    wrappedDeleteNativePushToken,
    wrappedExportHandler,
    wrappedFigmaOAuthCallback,
    wrappedFigmaOAuthDisconnect,
    wrappedFigmaOAuthStart,
    wrappedFigmaOAuthStatus,
    wrappedFileUsage,
    wrappedGetAvatar,
    wrappedGetConsistencyAsset,
    wrappedGetConsistencyAssetUsage,
    wrappedGetConsistencyAssetVersionBundle,
    wrappedGetFigmaFramePreview,
    wrappedGetFile,
    wrappedGetMcpAvailability,
    wrappedGetMcpServer,
    wrappedCreateMcpServer,
    wrappedUpdateMcpServer,
    wrappedDeleteMcpServer,
    wrappedGetMe,
    ...personalConnections.routeScope,
    ...createAwesomicRouteScope(deps, serverConfig),
    ...createAppsComposition({ pool: deps.pool, redis: deps.redis, config: serverConfig }).routeScope,
    ...createSignInRoutesComposition({ ...deps, config: serverConfig, auth }).routeScope,
    wrappedGetMeta,
    wrappedGetPipeline,
    wrappedGetProject,
    wrappedUpdateWorkspaceRollout,
    wrappedGetProjectActivity,
    wrappedGetProjectDesignMd,
    wrappedGetProjectFileSemantics,
    wrappedGetPrompt,
    wrappedGetRole,
    wrappedGetSite,
    wrappedGetTask,
    wrappedGetTeamDesignMd,
    wrappedImportUploadComplete,
    wrappedImportUploadInit,
    wrappedImportUploadStream,
    wrappedInstallMcpServer,
    wrappedListCanvasItems,
    wrappedListClassifiedFiles,
    wrappedListComments,
    wrappedListConsistencyAssets,
    wrappedListConsistencyFacts,
    wrappedListFigmaFrames,
    wrappedListFiles,
    wrappedListFolders,
    wrappedListImports,
    wrappedListInvites,
    wrappedListMcpInstallations,
    wrappedListMcpServers,
    wrappedListMembers,
    wrappedListMessages,
    wrappedListPipelines,
    wrappedListProjectCollaborators,
    wrappedListProjectTasks,
    wrappedListProjectUrlImports,
    wrappedListProjects,
    wrappedListSidebarNavigation,
    wrappedListSidebarProjectChats,
    wrappedSearchSidebarNavigation,
    wrappedFavoriteProject,
    wrappedUnfavoriteProject,
    wrappedImportProjectFavorites,
    wrappedListRoles,
    wrappedListSiteDomains,
    wrappedListSitePages,
    wrappedCreateSitePage,
    wrappedListSitePublishes,
    wrappedListSites,
    wrappedListTasks,
    wrappedLogin,
    wrappedDevLoginAs,
    wrappedLogout,
    wrappedPasswordResetConfirm,
    wrappedPasswordResetRequest,
    wrappedPatchCanvasItem,
    wrappedPinCanvasItem,
    wrappedProjectEventsSseHandler,
    wrappedProjectStorageUsage,
    wrappedPublishConsistencyAsset,
    wrappedPublishSite,
    wrappedPutMcpSecret,
    wrappedPutProjectDesignMd,
    wrappedPutProjectFileSemantics,
    wrappedPutTeamDesignMd,
    wrappedRefreshFigmaFile,
    wrappedRefreshLink,
    wrappedRegister,
    wrappedInstall,
    wrappedSigninCode,
    wrappedSetCredentials,
    wrappedGetAdmissionConfig,
    wrappedRegisterInvite,
    wrappedRestoreFile,
    wrappedRestoreFolder,
    wrappedReviewConsistencyFact,
    wrappedRevokeInvite,
    wrappedRollbackSitePublish,
    wrappedSetDefaultConsistencyAsset,
    wrappedSetPrimarySiteDomain,
    wrappedStreamFile,
    wrappedListFileVersions,
    wrappedFileVersionContent,
    wrappedUploadChunk,
    wrappedUploadChunkComplete,
    wrappedUploadChunkStatus,
    wrappedUploadChunkCancel,
    wrappedTestMcpInstallation,
    wrappedTestRole,
    wrappedTextSave,
    ...skillsRouteScope,
    wrappedUnpinCanvasItem,
    wrappedUpdateComment,
    wrappedUpdateConsistencyAsset,
    wrappedUpdateFile,
    wrappedUpdateFolder,
    wrappedUpdateMe,
    wrappedUpdatePipeline,
    wrappedUpdateProject,
    wrappedUpdateProjectCollaborator,
    wrappedUpdatePrompt,
    wrappedUpdateRole,
    wrappedUpdateSite,
    wrappedUpdateSitePageSource,
    wrappedUpdateSiteSubdomain,
    wrappedUpdateTask,
    wrappedUpdateTaskNotificationFollow,
    wrappedUpdateTaskPin,
    wrappedUploadAvatar,
    wrappedUpdateOnboarding,
    wrappedUploadInit,
    wrappedUsageByModel,
    wrappedUsageByRole,
    wrappedUsageByTask,
    wrappedUsageByUser,
    wrappedUsageCacheStats,
    wrappedUsageDaily,
    wrappedUsageRun,
    wrappedUsageUser,
    wrappedUsageSummary,
    wrappedValidateInvite,
    wrappedVerifyEmail,
    wrappedVerifySiteDomain,
  });

  const routeDispatcher = createRouteDispatcher({
    entries: [
      ...buildKeychainRouteEntries(deps.pool),
      ...buildModelAccessRouteEntries(deps.pool),
      ...(deps.browser ? buildServerBrowserRouteEntries(deps.pool, deps.browser) : []),
      ...buildAdminProviderCreditSettingsRouteEntries(deps.pool),
      ...buildAdminSwitchRouteEntries({ pool: deps.pool, marketplaceConfig }),
      ...buildAdminOverviewRouteEntries(
        deps.pool,
        marketplaceRevenue,
        serverConfig.billingMarginPercent ?? DEFAULT_BILLING_MARGIN_PERCENT,
        serverConfig.vercelToken && serverConfig.vercelTeamId
          ? { token: serverConfig.vercelToken, teamId: serverConfig.vercelTeamId }
          : null,
        serverConfig.cloudRunnerApiKey,
      ),
      ...routeEntries,
    ],
    hasAuthCredential,
    requireAuth: Boolean(deps.requireAuth),
    unauthorizedResponse,
    // Matching itself can throw (an invalid percent-escape in a path param) and
    // runs before the auth check below, so without this the error escapes into
    // `fetch` — which has no catch — as an unauthenticated 500.
    withErrorHandler,
    onRouteTiming: recordRouteTiming,
    onRouteStart: beginRouteInFlight,
    ...planWriteAdmission({ pool: deps.pool, billingEnabled: !!(deps.billingService || deps.billingEnabled) }),
  });

  const hostBrokerProxyDeps: HostBrokerProxyDeps = {
    sandboxBrokerEnabled,
    rateLimiter: sandboxProxyRateLimiter,
    verifyRuntimeToken: verifyRuntimeProxyToken,
    recordLlmUsage: recordRuntimeLlmUsage,
    recordSandboxLlmUsage,
    browseRuntime: {
      runtimeTokenStore,
      resolveRuntimeBrowseAuthority: createRuntimeBrowseAuthorityResolver(deps.pool),
    },
    admitSandboxLlmRequest: admitVercelSandboxLlmRequest,
    openRouterMedia: {
      resolveOpenRouterMediaPolicy,
      admitOpenRouterImageRequest,
      observeBrokeredMediaSpend,
      mediaRequestReplay,
      openRouterImageModelIds,
      openRouterVideoModelIds,
    },
    resolveOpenAiUpstream,
    anthropicMaxRequestBytes,
    chatEventBus: deps.chatEventBus,
    cursorProxyDeps,
    sandboxToolBrokerDeps,
    appRuntime: deps.agentSessionStore
      ? {
          pool: deps.pool,
          store: deps.agentSessionStore,
          manager: defaultAgentDevServerManager,
          runtimeDeps: {
            runtimeServerStore: deps.runtimeServerStore,
            runtimeTokenStore: deps.runtimeTokenStore,
            runtimeTokenCache,
            runtimeRunnerTransport: deps.runtimeRunnerTransport,
            withVercelAppTaskLock: withDedicatedVercelAppTaskLock,
            vercelAppDomainStore,
          },
          verifyRuntimeToken: verifyRuntimeProxyToken,
          rateLimiter: sandboxProxyRateLimiter,
        }
      : null,
  };
  const browserStream = deps.browser
    ? createBrowserStreamRelay({
        pool: deps.pool,
        runtime: deps.browser.runtime,
        isShuttingDown: deps.isShuttingDown,
        // An upgrade authenticates and may wake a VM: the same per-address backstop signed-in writes pass.
        rateLimit: (req) => preAuthMutationLimiters.credentialedIp.check(preAuthClientIp(req)),
      })
    : null;

  const server = listenApiServer({
    port: deps.port,
    maxRequestBodySize: loadProjectsConfig().maxUploadBytes,
    browserStream,
    async handle(req: Request, url: URL): Promise<Response> {
      const requestId = assignRequestId(req);
      const reqLog = createLogger("http", { request_id: requestId });
      const { pathname } = url;
      const method = req.method;

      // Legacy-site-domain hosts share the app's parent domain:
      // every method/path there is redirected before anything else runs.
      const legacySiteRedirect = legacySiteRedirectResponse(req, url);
      if (legacySiteRedirect) return legacySiteRedirect;

      // Disposable branded hosts own every method/path, including OPTIONS,
      // before CORS, brokers, static files, or route dispatch can observe it.
      const brandedAppResponse = await vercelAppDomainProxy(req);
      if (brandedAppResponse) {
        brandedAppResponse.headers.set("x-request-id", requestId);
        return brandedAppResponse;
      }
      // CORS preflight. The runtime preview gateway owns its own preflight (it
      // must reflect the `Origin: null` an opaque-origin sandboxed app sends,
      // which the shared allowlist middleware cannot express) — let its OPTIONS
      // fall through to the route handler instead of the generic preflight.
      if (isPreflight(req) && !isRuntimePreviewPath(url.pathname) && !isConnectPublicPath(url.pathname)) {
        return handlePreflight(req);
      }

      const brokerResponse = routeHostBrokerProxies(req, pathname, hostBrokerProxyDeps);
      if (brokerResponse) return brokerResponse;

      // Per-IP mutation limit, per-session for signed-in routes; see pre-auth-mutation-rate-limit.ts.
      const preAuthLimited = await checkPreAuthMutationRateLimit(req, pathname, preAuthMutationLimiters, (r) =>
        routeDispatcher.requiresAuth(r),
      );
      if (preAuthLimited) return applyCors(preAuthLimited, req);

      if (siteAppProxy) {
        const siteAppResponse = await siteAppProxy(req);
        if (siteAppResponse) {
          siteAppResponse.headers.set("x-request-id", requestId);
          return applyCors(siteAppResponse, req);
        }
      }
      const publicSiteResponse = await sitesRoutes.handlePublicSite(req);
      if (publicSiteResponse) {
        publicSiteResponse.headers.set("x-request-id", requestId);
        return applyCors(publicSiteResponse, req);
      }

      // A Site host (any depth, reserved labels too) that matched neither a runtime nor a
      // persistent Site never reaches Studio API/static routing, whatever the method.
      if (isUnderSitesBaseDomain(req.headers.get("host"))) {
        const brandedNotFound = vercelAppDomainNotFoundResponse(req);
        brandedNotFound.headers.set("x-request-id", requestId);
        return brandedNotFound;
      }

      const crossSiteRejection = rejectCrossSiteCookieWrite(req);
      if (crossSiteRejection) return applyCors(crossSiteRejection, req);

      let response = await routeDispatcher.handle(req);
      if (!response && deps.requireAuth && !routeDispatcher.isPublicRequest(req)) {
        if (!hasAuthCredential(req)) {
          response = unauthorizedResponse();
          response.headers.set("x-request-id", requestId);
          return applyCors(response, req);
        }
      }
      if (!response) {
        response = notFoundResponse(method, pathname);
      }

      if (!response) throw new Error(`Unhandled response for ${method} ${pathname}`);
      const finalResponse = response;
      finalResponse.headers.set("x-request-id", requestId);
      if (pathname.startsWith("/auth/account-deletion/")) finalResponse.headers.set("Cache-Control", "no-store");

      reqLog.debug(`${method} ${redactPathSecrets(pathname)}`, { status: finalResponse.status });

      // The preview gateway already set its own opaque-origin-aware CORS
      // (reflecting `Origin: null`, which the shared allowlist middleware cannot
      // express). Return it verbatim so applyCors does not overwrite the
      // reflected Allow-Origin / Allow-Headers or clone a streaming app body.
      if (isRuntimePreviewPath(pathname)) {
        return finalResponse;
      }
      if (isConnectPublicPath(pathname)) return finalResponse;

      // Apply CORS headers to all responses (except SSE which needs its own headers)
      if (finalResponse.headers.get("Content-Type") === "text/event-stream") {
        // For SSE, add CORS headers without cloning the body
        const sseResponse = applyCors(finalResponse, req);
        sseResponse.headers.set("x-request-id", requestId);
        return sseResponse;
      }

      return applyCors(finalResponse, req);
    },
  });

  return {
    server,
    closeCursorJwtIssuer: cursorProxyDeps.closeIssuer,
    trendsSubmitRuntime,
    async stop() {
      maintenance.stop();
      browserStream?.closeAll();
      server.stop(true);
      await defaultAgentDevServerManager.stopAll();
      await personalConnections.shutdown();
    },
  };
}
