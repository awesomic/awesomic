/**
 * Agent dev-server routes.
 *
 *   GET  /agent/sessions/:id/dev-server        — current local app runtime status
 *   POST /agent/sessions/:id/dev-server/start  — start the configured app server
 *   POST /agent/sessions/:id/dev-server/stop   — stop it
 *   PUT  /agent/sessions/:id/dev-server/config — edit the run/install commands (apply on next start)
 *
 * The process runs inside the session cwd. Runtime defaults come from
 * `somic.runtime.json` when present, otherwise package.json dev/start scripts.
 */

import { posix } from "node:path";
import type { AgentDevServerManager, AgentDevServerStatus } from "@/agent/dev-server.ts";
import { defaultAgentDevServerManager, terminateAgentDevServerDetachedCommand } from "@/agent/dev-server.ts";
import { buildLocalDevServerUrl } from "@/agent/dev-server-config.ts";
import { hostAgentRuntimeReadExecuteRoots } from "@/agent/providers/filesystem-confinement.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import { isClaimedProjectWorkspace, resolveClaimedWorkspaceMode } from "@/agent/workspace.ts";
import { requestHttpOrigin } from "@/api/auth-cookies.ts";
import { loadAppRuntimeSessionVm } from "@/api/lib/app-runtime-session-vm.ts";
import { decideAppRuntimeStart } from "@/api/lib/app-runtime-start-settlement.ts";
import { ensureProjectAppHostname, findProjectAppHostname, projectAppPublicUrl } from "@/api/lib/site-app-domain.ts";
import { VERCEL_APP_BASE_DOMAIN, vercelAppPublicUrl } from "@/api/lib/site-domain-helpers.ts";
import { confirmVercelAppPublicUrl, waitForVercelAppPublicUrl } from "@/api/lib/vercel-app-public-readiness.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireAgentSessionOwnerOrAdmin, requireAgentSessionViewer } from "@/api/middleware/require-owner.ts";
import { PREVIEW_PREFIX } from "@/api/routes/runtime-preview.ts";
import {
  VercelAppTaskBusyError,
  withVercelAppTaskLock as withVercelAppTaskLockHelper,
} from "@/api/routes/vercel-app-task-lock.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  AGENT_FILESYSTEM_POLICY_VERSION,
  type AgentFilesystemPolicy,
  APP_PROJECT_ONLY_FILESYSTEM_POLICY,
  APP_TASK_ONLY_FILESYSTEM_POLICY,
  agentFilesystemPolicyWorkingRoot,
} from "@/runtime/agent-filesystem-policy.ts";
import { toRemoteDevServerLogLines } from "@/runtime/dev-server-remote-logs.ts";
import {
  RUNTIME_BROKERED_PROVISIONING_REQUIRED_ERROR,
  RUNTIME_FILESYSTEM_POLICY_AUTHORITY_REQUIRED_ERROR,
  runnerRuntimeReadExecuteRoots,
  runnerSupportsBrokeredProvisioning,
  runnerSupportsFilesystemPolicyAuthority,
  runnerSupportsLegacyAppFilesystemPolicy,
} from "@/runtime/runner-bootstrap.ts";
import { runnerAppFilesystemTemporaryRoot } from "@/runtime/runner-filesystem-policy.ts";
import type { ActiveProjectAttachment, RuntimeServerStore } from "@/runtime/runtime-server-store.ts";
import type { RuntimeTokenCache } from "@/runtime/runtime-token-cache.ts";
import type { RuntimeTokenStore } from "@/runtime/runtime-token-store.ts";
import {
  RUNTIME_PREVIEW_TOKEN_TTL_MS,
  RUNTIME_RUNNER_TOKEN_TTL_MS,
  RUNTIME_TOKEN_AUDIENCE_PREVIEW_ROUTE,
  RUNTIME_TOKEN_AUDIENCE_RUNNER_COMMAND,
  type RuntimeTokenAudience,
  runtimeServerName,
} from "@/runtime/runtime-wire.ts";
import type { VercelAppDomain } from "@/runtime/vercel-app-domain-store.ts";
import { APP_RUNTIME_MAX_UNATTENDED_MS, planAppRuntimeIdleKeepalive } from "@/sandbox/app-runtime-idle-keepalive.ts";
import {
  ensureRegisteredAppRuntimeTimeoutKeepalive,
  replaceRegisteredAppRuntimeTimeoutKeepalive,
  stopRegisteredAppRuntimeTimeoutKeepalive,
} from "@/sandbox/app-runtime-timeout-keepalive.ts";
import type { VercelAppRuntimeHandle } from "@/sandbox/backend.ts";
import { DigitalOceanDropletBackend } from "@/sandbox/backends/digitalocean.ts";
import {
  attachRunningVercelChatSandbox,
  inspectAppRuntimeReceipt,
  inspectVercelSnapshotStorage,
  isVercelAppCommandGoneError,
  type VercelAppRuntimeReceiptInspection,
  VercelAppRuntimeReceiptInvalidError,
  VercelSandboxGoneError,
} from "@/sandbox/backends/vercel.ts";
import { RunnerRpcClient, RunnerRpcError, type RunnerRpcTransport } from "@/sandbox/digitalocean/runner-rpc.ts";
import { pushWorkspaceToSandbox } from "@/sandbox/file-bridge.ts";
import type { ProjectPreviewState } from "@/sandbox/project-preview-relaunch.ts";
import { estimateVercelSnapshotStorageMonthlyUsd } from "@/sandbox/snapshot-storage-cost.ts";
import { CHAT_SANDBOX_IDLE_DESTROY_MS } from "@/sandbox/task-sandbox-idle-eligibility.ts";
import { ensureSandboxTimeoutCoverage } from "@/sandbox/timeout-deadline.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { isValidUUID, NotFoundError, ValidationError, WorkerError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import {
  findRelaunchedProjectPreview,
  forgetProjectPreview,
  loadProjectDevServerConfig,
  recordProjectPreview,
  relaunchedProjectPreviewStatus,
  releaseRelaunchedProjectPreview,
  updateProjectDevServerConfigFile,
} from "./agent-dev-server-project-preview.ts";
import { createAgentDevServerRuntimeResolver, runnerNotReadyReason } from "./agent-dev-server-runtime.ts";

const BRANDED_APP_URL_SUFFIX = `.${VERCEL_APP_BASE_DOMAIN}/`;

const log = createLogger("agent-dev-server");

export type AgentDevServerAction = "status" | "start" | "stop" | "config";

export interface AgentDevServerPath {
  sessionId: string;
  action: AgentDevServerAction;
}

export interface AgentDevServerRuntimeDeps {
  vercelAppDomainStore?: {
    allocateAndActivate(input: {
      teamId: string;
      projectId: string;
      taskId: string;
      projectName: string;
      sandboxName: string;
      providerSessionId: string;
      receiptCmdId: string;
      port: number;
      expiresAt: Date;
    }): Promise<VercelAppDomain>;
    findByTask(taskId: string): Promise<VercelAppDomain | null>;
    retireTask(taskId: string, reason: string): Promise<number>;
  };
  runtimeServerStore?: Pick<
    RuntimeServerStore,
    | "getActiveProjectAttachmentWithServer"
    | "getProjectRuntimeServer"
    | "withDevServerOperationLock"
    | "claimDevServerLease"
    | "releaseDevServerLease"
    | "updateActiveAttachment"
    | "clearDevServerState"
  >;
  runtimeTokenStore?: RuntimeTokenStore;
  /** Shared per-worker token cache so 2s status polls don't mint a row each call. */
  runtimeTokenCache?: RuntimeTokenCache;
  runtimeRunnerTransport?: RunnerRpcTransport;
  pushWorkspaceToSandbox?: typeof pushWorkspaceToSandbox;
  /** Host-only exact-session attach for the current Vercel chat sandbox. */
  attachVercelChatSandbox?: typeof attachRunningVercelChatSandbox;
  /** GET-only receipt observer; never resumes or repairs a chat sandbox. */
  inspectAppRuntimeReceipt?: typeof inspectAppRuntimeReceipt;
  /** GET-only snapshot observer; never resumes, creates, or retains a snapshot. */
  inspectVercelSnapshotStorage?: typeof inspectVercelSnapshotStorage;
  /** Host-only task lock for Vercel app process/receipt mutations. */
  withVercelAppTaskLock?: <T>(taskId: string, operation: () => Promise<T>) => Promise<T>;
  /** Confirms that a provider-published route reaches the configured health path. */
  confirmVercelAppPublicUrl?: typeof confirmVercelAppPublicUrl;
  waitForVercelAppPublicUrl?: typeof waitForVercelAppPublicUrl;
  /** Test seam for the shared provider-timeout coverage contract. */
  ensureSandboxTimeoutCoverage?: typeof ensureSandboxTimeoutCoverage;
}

// Remote log tail returned when the local dev-server manager has no record for
// the session (worker restarted, or another worker started the app).
const REMOTE_LOG_TAIL_LINES = 200;

/**
 * Wire code for a start whose install/setup/app phase failed. Returned with
 * HTTP 200 + `start_failed: true` + the full dev_server status (including the
 * captured phase logs) — NOT a 5xx, which the UI client auto-retries and would
 * re-run the failed install. Mirrors the stop path's `remote_kill_failed` shape.
 */
export const DEV_SERVER_START_FAILED_CODE = "DEV_SERVER_START_FAILED";
export const DEV_SERVER_PUBLIC_PREVIEW_NOT_READY = "App server is running but its public preview did not become ready.";
export const DEV_SERVER_LEASE_CONFLICT_CODE = "DEV_SERVER_LEASE_CONFLICT";
/** The provider says the project computer is gone: only a new chat turn brings
 * up a fresh one, so polling or retrying start cannot change the answer. */
export const PROJECT_COMPUTER_GONE_CODE = "PROJECT_COMPUTER_GONE";
export const PROJECT_COMPUTER_GONE_MESSAGE =
  "This project's computer has shut down, so the app cannot start on it, and retrying will not bring it back. The next message in this chat starts a fresh computer; start the app again after that.";
export const RUNTIME_SCOPE_MISMATCH_CODE = "RUNTIME_SCOPE_MISMATCH";
export const RUNTIME_BROKERED_PROVISIONING_REQUIRED_CODE = "RUNTIME_BROKERED_PROVISIONING_REQUIRED";
export const RUNTIME_FILESYSTEM_POLICY_AUTHORITY_REQUIRED_CODE = "RUNTIME_FILESYSTEM_POLICY_AUTHORITY_REQUIRED";

function runtimeRunnerUnavailableResponse(): Response {
  return jsonResponse(
    {
      error: "DigitalOcean runtime runner unavailable",
      code: "RUNTIME_RUNNER_UNAVAILABLE",
    },
    503,
  );
}

function brokeredProvisioningRequiredResponse(): Response {
  return jsonResponse(
    {
      error: RUNTIME_BROKERED_PROVISIONING_REQUIRED_ERROR,
      code: RUNTIME_BROKERED_PROVISIONING_REQUIRED_CODE,
    },
    503,
  );
}

/**
 * The origin the browser reached the gateway on. Behind a TLS-terminating proxy
 * (Caddy) the worker itself sees plain http, so an https page would get an
 * http preview URL the browser refuses to frame; the proxy's
 * X-Forwarded-Proto says which scheme the browser used. Only http/https count.
 */
export function previewGatewayOrigin(req: Request): string {
  return requestHttpOrigin(req);
}

function filesystemPolicyAuthorityRequiredResponse(): Response {
  return jsonResponse(
    {
      error: RUNTIME_FILESYSTEM_POLICY_AUTHORITY_REQUIRED_ERROR,
      code: RUNTIME_FILESYSTEM_POLICY_AUTHORITY_REQUIRED_CODE,
    },
    503,
  );
}

/**
 * Distinct from runtimeRunnerUnavailableResponse (infra/transport not
 * configured at all): this means a DO runtime IS committed to the project but
 * isn't ready yet (still provisioning/bootstrapping, or active without a
 * registered runner URL) — the caller should poll again, not assume the
 * feature is broken.
 */
function runtimeNotReadyResponse(reason: string): Response {
  return jsonResponse({ error: reason, code: "RUNTIME_NOT_READY" }, 503);
}

function devServerLeaseConflictResponse(): Response {
  return jsonResponse(
    {
      error: "Another chat owns this project's app server. Stop it from that chat, then retry.",
      code: DEV_SERVER_LEASE_CONFLICT_CODE,
    },
    409,
  );
}

function devServerOperationBusyResponse(): Response {
  return jsonResponse(
    {
      error: "An app-server operation is already in progress for this project. Retry shortly.",
      code: DEV_SERVER_LEASE_CONFLICT_CODE,
    },
    409,
  );
}

function runtimeScopeMismatchResponse(): Response {
  return jsonResponse(
    {
      error: "The attached DigitalOcean runtime does not belong to this task team and project.",
      code: RUNTIME_SCOPE_MISMATCH_CODE,
    },
    409,
  );
}

export function parseAgentDevServerPath(pathname: string): AgentDevServerPath | null {
  const m = pathname.match(/^\/agent\/sessions\/([0-9a-f-]+)\/dev-server(?:\/(start|stop|config))?$/i);
  if (!m) return null;
  const rawAction = m[2];
  return {
    sessionId: m[1] ?? "",
    action: rawAction === "start" || rawAction === "stop" || rawAction === "config" ? rawAction : "status",
  };
}

export function createAgentDevServerHandler(
  pool: PgPool,
  store: AgentSessionStore,
  manager: AgentDevServerManager = defaultAgentDevServerManager,
  runtimeDeps: AgentDevServerRuntimeDeps = {},
) {
  // Runtime selection is process configuration, not request state. Capture it
  // once so concurrent requests (and isolated test handlers) cannot observe a
  // different lane halfway through an operation.
  const runtimeConfig = loadConfigSafe();
  const vercelSandboxEnabled = runtimeConfig.useVercelSandbox === true;
  const vercelPublicEmissionEnabled = runtimeConfig.vercelPublicAppGatewayEnabled;
  const taskVmIdleDestroyMs = CHAT_SANDBOX_IDLE_DESTROY_MS;
  const { resolveActiveRuntime, resolveUnusableDigitalOceanReason } = createAgentDevServerRuntimeResolver({
    pool,
    runtimeServerStore: runtimeDeps.runtimeServerStore,
    log,
  });

  /** Status is a read anyone who can view the chat may make; start, stop and config change the app. */
  async function loadSession(sessionId: string, ctx: AuthContext, access: "view" | "edit") {
    if (!isValidUUID(sessionId)) throw new ValidationError("session_id must be a valid UUID");
    if (access === "view") await requireAgentSessionViewer(pool, sessionId, ctx);
    else await requireAgentSessionOwnerOrAdmin(pool, sessionId, ctx);
    const session = await store.getById(sessionId);
    if (!session) throw new NotFoundError("Session", sessionId);
    return session;
  }

  /** Mint (or reuse, via the shared cache) a scoped runtime token for a server. */
  async function issueRuntimeToken(
    audience: RuntimeTokenAudience,
    server: { id: string; team_id: string; project_id: string },
    ttlMs: number,
  ): Promise<string | null> {
    if (!runtimeDeps.runtimeTokenStore) return null;
    const input = {
      audience,
      teamId: server.team_id,
      serverId: server.id,
      projectId: server.project_id,
      ttlMs,
    };
    if (runtimeDeps.runtimeTokenCache) return runtimeDeps.runtimeTokenCache.getOrIssue(input);
    return (await runtimeDeps.runtimeTokenStore.issue(input)).token;
  }

  /**
   * Best-effort kill of the app process running on the Droplet, by the process id
   * recorded on the attachment. Returns whether the remote kill succeeded so the
   * caller can decide whether to clear DB state (a failed kill must NOT clear the
   * id — otherwise the process leaks with no handle left to retry).
   */
  async function killRemoteDevServer(
    server: { id: string; team_id: string; project_id: string; runner_url: string | null },
    cmdId: string,
  ): Promise<boolean> {
    if (!server.runner_url || !runtimeDeps.runtimeTokenStore) return false;
    const token = await issueRuntimeToken(RUNTIME_TOKEN_AUDIENCE_RUNNER_COMMAND, server, RUNTIME_RUNNER_TOKEN_TTL_MS);
    if (!token) return false;
    const runner = new RunnerRpcClient({
      runnerUrl: server.runner_url,
      token,
      transport: runtimeDeps.runtimeRunnerTransport,
    });
    try {
      await runner.kill(cmdId, "SIGTERM");
      return true;
    } catch (err) {
      if (err instanceof RunnerRpcError && err.status === 401) {
        runtimeDeps.runtimeTokenCache?.evict(server.id, RUNTIME_TOKEN_AUDIENCE_RUNNER_COMMAND);
      }
      return false;
    }
  }

  async function resolveStartSandbox(activeRuntime: ActiveProjectAttachment | null, sessionId: string) {
    if (!activeRuntime || !runtimeDeps.runtimeTokenStore) return null;
    return new DigitalOceanDropletBackend({
      server: activeRuntime.server,
      tokenStore: runtimeDeps.runtimeTokenStore,
      workspaceRoot: activeRuntime.attachment.workspace_path,
      transport: runtimeDeps.runtimeRunnerTransport,
      commandSessionId: sessionId,
    }).acquire({
      name: runtimeServerName(activeRuntime.server.id),
      persistent: true,
      fromSnapshotId: null,
    });
  }

  async function resolveVercelAppSandbox(
    session: Awaited<ReturnType<typeof loadSession>>,
  ): Promise<VercelAppRuntimeHandle | null> {
    const vm = await loadAppRuntimeSessionVm(pool, session);
    if (!vm) return null;
    const { sandboxName, projectId } = vm;
    return (runtimeDeps.attachVercelChatSandbox ?? attachRunningVercelChatSandbox)({
      taskId: session.task_id,
      projectId,
      sandboxName,
    });
  }

  /**
   * Attachment for callers to whom an absent sandbox is a normal outcome:
   * stopping an app that is already gone, or looking up a public URL that
   * cannot exist. Only `start` must report the absence, because only `start`
   * is a request the user expects to succeed.
   */
  async function resolveVercelAppSandboxIfPresent(
    session: Awaited<ReturnType<typeof loadSession>>,
  ): Promise<VercelAppRuntimeHandle | null> {
    try {
      return await resolveVercelAppSandbox(session);
    } catch (error) {
      if (error instanceof VercelSandboxGoneError) return null;
      throw error;
    }
  }

  async function inspectVercelAppRuntimeReceipt(
    session: Awaited<ReturnType<typeof loadSession>>,
  ): Promise<VercelAppRuntimeReceiptInspection | null> {
    const vm = await loadAppRuntimeSessionVm(pool, session);
    if (!vm) return null;
    const { sandboxName, projectId } = vm;
    return (runtimeDeps.inspectAppRuntimeReceipt ?? inspectAppRuntimeReceipt)({
      taskId: session.task_id,
      projectId,
      sandboxName,
    });
  }

  async function inspectVercelAppSnapshotStorage(
    session: Awaited<ReturnType<typeof loadSession>>,
  ): Promise<number | null> {
    // A focused receipt observer must not silently mix fixture state with a
    // live provider lookup. Callers that override receipt inspection can opt
    // into snapshot storage independently through the matching seam.
    if (runtimeDeps.inspectAppRuntimeReceipt && !runtimeDeps.inspectVercelSnapshotStorage) return null;
    const vm = await loadAppRuntimeSessionVm(pool, session);
    if (!vm) return null;
    const { sandboxName, projectId } = vm;
    return (runtimeDeps.inspectVercelSnapshotStorage ?? inspectVercelSnapshotStorage)({
      taskId: session.task_id,
      projectId,
      sandboxName,
    });
  }

  async function localVercelTaskSessions(taskId: string): Promise<Array<{ id: string; cwdPath: string }>> {
    const sessions = await pool.query<{ id: string; cwd_path: string }>(
      `SELECT id, cwd_path FROM agent_sessions WHERE task_id = $1`,
      [taskId],
    );
    return sessions.rows
      .filter((session) => typeof session.cwd_path === "string" && session.cwd_path.length > 0)
      .map((session) => ({ id: session.id, cwdPath: session.cwd_path }));
  }

  async function withVercelAppTaskLock<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    if (runtimeDeps.withVercelAppTaskLock) return runtimeDeps.withVercelAppTaskLock(taskId, operation);
    return withVercelAppTaskLockHelper({ pool, taskId, operation });
  }

  async function reconcileVercelAppStatus(
    status: AgentDevServerStatus,
    inspection: VercelAppRuntimeReceiptInspection | null,
  ): Promise<AgentDevServerStatus> {
    const withoutTaskReceipt = (): AgentDevServerStatus => ({
      ...status,
      state: "stopped",
      devServerProcessId: null,
      startedAt: null,
      exitedAt: null,
      exitCode: null,
      signalCode: null,
    });
    // A task-owned receipt is the only durable authority for a Vercel app
    // command. A process-local record cannot substitute for an absent sandbox
    // inspection or receipt, even while the broader chat VM is still running.
    if (!inspection?.receipt) return withoutTaskReceipt();
    const receipt = inspection.receipt;
    const url = buildLocalDevServerUrl({
      host: status.config.host,
      port: receipt.port,
      path: status.config.previewPath,
    });
    if (!inspection.running) {
      return {
        ...status,
        config: { ...status.config, port: receipt.port, url },
        url,
        state: "stopped",
        devServerProcessId: null,
        startedAt: receipt.startedAt,
        exitedAt: null,
        exitCode: null,
      };
    }
    if (!inspection.command) return status;
    let command: Awaited<ReturnType<VercelAppRuntimeHandle["getAppCommand"]>>;
    try {
      command = await inspection.command.getAppCommand(receipt.cmdId);
    } catch (error) {
      // Status is an observer: once Vercel confirms that the detached command
      // vanished with its stopping/stopped session, report the honest stopped
      // state and let the next Start/Stop operation repair the durable receipt.
      // Authentication, transport, and arbitrary status-shaped failures remain
      // fail-closed instead of being mistaken for provider-confirmed absence.
      if (isVercelAppCommandGoneError(error)) return withoutTaskReceipt();
      throw error;
    }
    return {
      ...status,
      config: {
        ...status.config,
        port: receipt.port,
        url,
      },
      url,
      state: command.exitCode === null ? "running" : "exited",
      devServerProcessId: receipt.cmdId,
      startedAt: receipt.startedAt,
      exitedAt: command.exitCode === null ? null : new Date().toISOString(),
      exitCode: command.exitCode,
    };
  }

  async function previewGatewayUrl(
    req: Request,
    activeRuntime: ActiveProjectAttachment | null,
    previewPath: string,
  ): Promise<string | null> {
    if (!activeRuntime) return null;
    const token = await issueRuntimeToken(
      RUNTIME_TOKEN_AUDIENCE_PREVIEW_ROUTE,
      activeRuntime.server,
      RUNTIME_PREVIEW_TOKEN_TTL_MS,
    );
    if (!token) return null;
    return new URL(`${PREVIEW_PREFIX}${encodeURIComponent(token)}${previewPath}`, previewGatewayOrigin(req)).toString();
  }

  async function withPreviewGateway(
    req: Request,
    status: AgentDevServerStatus,
    activeRuntime: ActiveProjectAttachment | null,
  ): Promise<AgentDevServerStatus> {
    const gatewayUrl = await previewGatewayUrl(req, activeRuntime, status.config.previewPath);
    if (!gatewayUrl) return status;
    return {
      ...status,
      url: gatewayUrl,
      config: { ...status.config, url: gatewayUrl },
    };
  }

  async function reconcileRemoteStatus(
    req: Request,
    status: AgentDevServerStatus,
    activeRuntime: ActiveProjectAttachment | null,
  ): Promise<AgentDevServerStatus> {
    const cmdId = activeRuntime?.attachment.dev_server_process_id;
    if (!activeRuntime || !cmdId || !runtimeDeps.runtimeTokenStore || !activeRuntime.server.runner_url) return status;
    const token = await issueRuntimeToken(
      RUNTIME_TOKEN_AUDIENCE_RUNNER_COMMAND,
      activeRuntime.server,
      RUNTIME_RUNNER_TOKEN_TTL_MS,
    );
    if (!token) return status;
    const runner = new RunnerRpcClient({
      runnerUrl: activeRuntime.server.runner_url,
      token,
      transport: runtimeDeps.runtimeRunnerTransport,
    });
    let remote: Awaited<ReturnType<RunnerRpcClient["devServerStatus"]>>;
    try {
      remote = await runner.devServerStatus(cmdId);
    } catch (err) {
      if (err instanceof RunnerRpcError && err.status === 401) {
        runtimeDeps.runtimeTokenCache?.evict(activeRuntime.server.id, RUNTIME_TOKEN_AUDIENCE_RUNNER_COMMAND);
      }
      // Runner unreachable / token rejected: surface the last-known status rather
      // than crashing the poll. Preview URL is still refreshed below.
      return withPreviewGateway(req, { ...status, devServerProcessId: cmdId }, activeRuntime);
    }
    if (!remote.running && remote.exitCode !== null) {
      // A status poll may have observed the previous command immediately before
      // its owner began a restart. Serialize the cleanup with start/stop and
      // retain the process-id CAS so that stale status never clears the active
      // operation's lease or the replacement command.
      await runtimeDeps.runtimeServerStore?.withDevServerOperationLock(activeRuntime.server.project_id, async () => {
        await runtimeDeps.runtimeServerStore?.clearDevServerState(activeRuntime.server.id, cmdId);
      });
    }
    // When the local manager has no record for this session (worker restarted, or
    // a teammate on another worker started the app) status.logs is empty — tail
    // the runner's logs so every viewer sees output. Redaction happens INSIDE
    // toRemoteDevServerLogLines after whole-line reassembly.
    let logs = status.logs;
    if (status.logs.length === 0) {
      try {
        // Single-shot snapshot of the runner's retained (ring-buffered) entries —
        // NOT streamRunnerLogs, which polls until the process exits.
        const batch = await runner.logs(cmdId, null);
        logs = toRemoteDevServerLogLines(batch.entries, new Date().toISOString(), REMOTE_LOG_TAIL_LINES);
      } catch (err) {
        if (err instanceof RunnerRpcError && err.status === 401) {
          runtimeDeps.runtimeTokenCache?.evict(activeRuntime.server.id, RUNTIME_TOKEN_AUDIENCE_RUNNER_COMMAND);
        }
      }
    }
    const reconciled: AgentDevServerStatus = {
      ...status,
      state: remote.running ? "running" : remote.exitCode === null ? status.state : "exited",
      devServerProcessId: cmdId,
      exitCode: remote.exitCode,
      exitedAt: remote.running ? null : status.exitedAt,
      logs,
    };
    // Always mint a fresh gateway URL (cached, <5min-fresh) so a viewer never
    // gets a preview_url whose token has already expired.
    return withPreviewGateway(req, reconciled, activeRuntime);
  }

  return async function handleAgentDevServer(req: Request, ctx: AuthContext): Promise<Response> {
    const parsed = parseAgentDevServerPath(new URL(req.url).pathname);
    if (!parsed) return jsonResponse({ error: "Not Found", code: "NOT_FOUND" }, 404);

    if (parsed.action === "status" && req.method !== "GET") {
      return jsonResponse({ error: "Method Not Allowed", code: "METHOD_NOT_ALLOWED" }, 405);
    }
    if ((parsed.action === "start" || parsed.action === "stop") && req.method !== "POST") {
      return jsonResponse({ error: "Method Not Allowed", code: "METHOD_NOT_ALLOWED" }, 405);
    }
    if (parsed.action === "config" && req.method !== "PUT") {
      return jsonResponse({ error: "Method Not Allowed", code: "METHOD_NOT_ALLOWED" }, 405);
    }

    const session = await loadSession(parsed.sessionId, ctx, parsed.action === "status" ? "view" : "edit");
    const runtimeResolution = await resolveActiveRuntime(session);
    // The project preview and Drive belong to chats on the project tree, never a legacy private-tree chat.
    const projectTreeId = isClaimedProjectWorkspace(runtimeResolution.projectId, session.cwd_path)
      ? runtimeResolution.projectId
      : null;
    if (parsed.action === "config") {
      const body = await readJsonBody(req);
      const hasDevCommand = Object.hasOwn(body, "dev_command");
      const hasInstallCommand = Object.hasOwn(body, "install_command");
      const hasPreviewPath = Object.hasOwn(body, "preview_path");
      if (!hasDevCommand && !hasInstallCommand && !hasPreviewPath) {
        throw new ValidationError("nothing to update: provide dev_command, install_command, or preview_path");
      }
      await updateProjectDevServerConfigFile(projectTreeId, session.cwd_path, session.id, {
        ...(hasDevCommand ? { devCommand: body.dev_command } : {}),
        ...(hasInstallCommand ? { installCommand: body.install_command } : {}),
        ...(hasPreviewPath ? { previewPath: body.preview_path } : {}),
      });
    }
    if (runtimeResolution.scopeMismatch) return runtimeScopeMismatchResponse();
    const initialRuntimeNotReadyReason = runnerNotReadyReason(runtimeResolution);
    if (initialRuntimeNotReadyReason) return runtimeNotReadyResponse(initialRuntimeNotReadyReason);
    const activeRuntime = runtimeResolution.activeRuntime;
    const useVercelAppRuntime = !activeRuntime && vercelSandboxEnabled;
    const claimedWorkspaceModelEnabled =
      parsed.action === "start"
        ? resolveClaimedWorkspaceMode(session.task_id, runtimeResolution.projectId, session.cwd_path) === "project"
        : runtimeResolution.workspaceModelEnabled;
    if (
      parsed.action === "start" &&
      claimedWorkspaceModelEnabled &&
      activeRuntime &&
      !runnerSupportsBrokeredProvisioning(activeRuntime.server.bootstrap_version, activeRuntime.server.runner_version)
    ) {
      return brokeredProvisioningRequiredResponse();
    }
    if (
      parsed.action === "start" &&
      activeRuntime &&
      !(claimedWorkspaceModelEnabled
        ? runnerSupportsFilesystemPolicyAuthority(
            activeRuntime.server.bootstrap_version,
            activeRuntime.server.runner_version,
          )
        : runnerSupportsLegacyAppFilesystemPolicy(
            activeRuntime.server.bootstrap_version,
            activeRuntime.server.runner_version,
          ))
    ) {
      return filesystemPolicyAuthorityRequiredResponse();
    }
    if (
      activeRuntime &&
      parsed.action === "start" &&
      (!runtimeDeps.runtimeTokenStore || !runtimeDeps.runtimeRunnerTransport)
    ) {
      return runtimeRunnerUnavailableResponse();
    }
    if (parsed.action === "start" && !activeRuntime) {
      const unusableReason = await resolveUnusableDigitalOceanReason(session);
      if (unusableReason) return runtimeNotReadyResponse(unusableReason);
    }
    const runResolvedAction = async (activeRuntime: ActiveProjectAttachment | null): Promise<Response> => {
      if ((parsed.action === "start" || parsed.action === "stop") && activeRuntime) {
        const claim = await runtimeDeps.runtimeServerStore?.claimDevServerLease({
          serverId: activeRuntime.server.id,
          teamId: activeRuntime.server.team_id,
          projectId: activeRuntime.server.project_id,
          taskId: session.task_id,
        });
        if (!claim || claim.outcome !== "acquired") return devServerLeaseConflictResponse();
        activeRuntime = { ...activeRuntime, attachment: claim.attachment };
      }
      // One app per project: if a previous app is still tracked as running on the
      // Droplet, kill it only after the attachment lease proves this is a
      // legitimate same-task restart across provider sessions. A sibling-task
      // claim returned 409 above, before any runner call.
      let remoteKillFailed = false;
      if (parsed.action === "start" && activeRuntime?.attachment.dev_server_process_id) {
        const killedOld = await killRemoteDevServer(
          activeRuntime.server,
          activeRuntime.attachment.dev_server_process_id,
        );
        if (!killedOld) {
          // Runner unreachable: do NOT start a second app. Starting now would
          // overwrite the attachment's process id with the new one and orphan the
          // old process forever (no handle left to retry). Keep the old id in the
          // DB, surface the failure, and let the caller retry once the runtime is
          // reachable — mirrors the STOP path's remote_kill_failed contract.
          return jsonResponse(
            {
              error: "Could not stop the previous app on this server; retry once the runtime is reachable.",
              code: "RUNTIME_APP_STOP_FAILED",
              remote_kill_failed: true,
            },
            503,
          );
        }
        // The old process is gone. Clear only its persisted app state while
        // retaining this task's lease, so a failed replacement start remains
        // recoverable by the same owner instead of pointing at a dead command id.
        await runtimeDeps.runtimeServerStore?.updateActiveAttachment({
          serverId: activeRuntime.server.id,
          expectedLeaseOwner: session.task_id,
          devServerProcessId: null,
          previewUrl: null,
          lastLogCursor: null,
        });
      }
      const releaseFailedStartLeaseIfIdle = async (reportedProcessId: string | null): Promise<void> => {
        if (!activeRuntime || reportedProcessId || !runtimeDeps.runtimeServerStore) return;
        // Re-read the authoritative attachment after the failure. The claim may
        // have been followed by a remote process-state update; releasing from the
        // pre-claim snapshot would erase ownership of that surviving process.
        const refreshed = await resolveActiveRuntime(session, runtimeResolution.projectTarget);
        if (
          refreshed.scopeMismatch ||
          !refreshed.activeRuntime ||
          refreshed.activeRuntime.server.id !== activeRuntime.server.id ||
          refreshed.activeRuntime.attachment.dev_server_process_id
        ) {
          return;
        }
        await runtimeDeps.runtimeServerStore.releaseDevServerLease({
          serverId: activeRuntime.server.id,
          teamId: activeRuntime.server.team_id,
          projectId: activeRuntime.server.project_id,
          taskId: session.task_id,
        });
      };
      let startSandbox = null;
      let vercelAppSandbox: VercelAppRuntimeHandle | null = null;
      let timeoutKeepaliveConfirmedBeforeStart = true;
      let filesystemPolicy: AgentFilesystemPolicy | undefined;
      let reusedExistingApp = false;
      let reusedExistingStatus: AgentDevServerStatus | null = null;
      let relaunchedPreview: ProjectPreviewState | null = null;
      if (parsed.action === "start") {
        try {
          try {
            vercelAppSandbox = useVercelAppRuntime ? await resolveVercelAppSandbox(session) : null;
          } catch (error) {
            // Terminal, not transient: the project computer is gone, so
            // `RUNTIME_NOT_READY` would tell the caller to poll for something
            // that will never arrive.
            if (error instanceof VercelSandboxGoneError) {
              return jsonResponse({ error: PROJECT_COMPUTER_GONE_MESSAGE, code: PROJECT_COMPUTER_GONE_CODE }, 409);
            }
            throw error;
          }
          startSandbox = vercelAppSandbox ?? (await resolveStartSandbox(activeRuntime, session.id));
          if (useVercelAppRuntime && !vercelAppSandbox) {
            return jsonResponse({ error: "Vercel chat sandbox is not attachable yet", code: "RUNTIME_NOT_READY" }, 503);
          }
          if (vercelAppSandbox) {
            const priorReceipt = await vercelAppSandbox.readAppRuntimeReceipt(session.task_id);
            if (priorReceipt) {
              const taskSessions = await localVercelTaskSessions(session.task_id);
              const localStatuses = await Promise.all(
                taskSessions.map(async (candidate) => ({
                  candidate,
                  status: await manager.status(candidate.id, candidate.cwdPath),
                })),
              );
              const localOwner = localStatuses.find(
                ({ status }) => status.state === "running" && status.devServerProcessId === priorReceipt.cmdId,
              );
              let providerStillRunning = Boolean(localOwner);
              if (!localOwner) {
                try {
                  const priorCommand = await vercelAppSandbox.getAppCommand(priorReceipt.cmdId);
                  providerStillRunning = priorCommand.exitCode === null;
                } catch (error) {
                  if (!isVercelAppCommandGoneError(error)) throw error;
                  providerStillRunning = false;
                }
              }
              const diskConfig = await loadProjectDevServerConfig(projectTreeId, session.cwd_path, session.id);
              const disposition = decideAppRuntimeStart({
                currentProcessRunning: providerStillRunning,
                runningCommand: localOwner?.status.command ?? null,
                configuredCommand: diskConfig.devCommand,
                localOwnerSessionId: localOwner?.candidate.id ?? null,
                requestingSessionId: session.id,
              });
              if (disposition === "reuse") {
                if (!localOwner) throw new Error("app runtime reuse requires a local owner");
                reusedExistingApp = true;
                reusedExistingStatus = localOwner.status;
              } else {
                await manager.stopTaskSessions(taskSessions);
                if (localOwner) {
                  // The manager drained the exact local owner above; never also
                  // call the provider recovery kill for a non-idempotent SDK cmd.
                } else if (providerStillRunning) {
                  try {
                    const priorCommand = await vercelAppSandbox.getAppCommand(priorReceipt.cmdId);
                    if (priorCommand.exitCode === null) await terminateAgentDevServerDetachedCommand(priorCommand);
                  } catch (error) {
                    // The provider command can exit while local task sessions
                    // drain. That confirms replacement is safe; only transport
                    // or other noncanonical failures must retain the receipt.
                    if (!isVercelAppCommandGoneError(error)) throw error;
                  }
                }
                await vercelAppSandbox.removeAppRuntimeReceipt(session.task_id);
              }
            } else {
              relaunchedPreview = await findRelaunchedProjectPreview(projectTreeId);
            }
            if (relaunchedPreview) {
              // The project VM brought its preview back on wake: return that one
              // instead of killing it to start the same command again.
              reusedExistingApp = true;
              reusedExistingStatus = relaunchedProjectPreviewStatus(
                await manager.status(session.id, session.cwd_path),
                relaunchedPreview,
              );
            } else if (!priorReceipt) {
              const leftoverSessions = await localVercelTaskSessions(session.task_id);
              const leftoverRunning = await Promise.all(
                leftoverSessions.map(async (candidate) => manager.status(candidate.id, candidate.cwdPath)),
              );
              if (leftoverRunning.some((candidateStatus) => candidateStatus.state === "running")) {
                await manager.stopTaskSessions(leftoverSessions);
              }
            }
          }
          if (!reusedExistingApp) {
            const runtimeReadExecuteRoots = startSandbox
              ? runnerRuntimeReadExecuteRoots(activeRuntime?.server.runner_version)
              : hostAgentRuntimeReadExecuteRoots();
            if (!claimedWorkspaceModelEnabled) {
              const taskRoot = startSandbox
                ? posix.join(startSandbox.workspaceRoot ?? "", "artifacts", session.task_id)
                : posix.resolve(session.cwd_path);
              const workspaceRoot = posix.dirname(posix.dirname(taskRoot));
              filesystemPolicy = {
                version: AGENT_FILESYSTEM_POLICY_VERSION,
                kind: APP_TASK_ONLY_FILESYSTEM_POLICY,
                taskId: session.task_id,
                taskRoot,
                temporaryRoot: runnerAppFilesystemTemporaryRoot(workspaceRoot, session.id),
                runtimeReadExecuteRoots,
                authReadRoots: [],
              };
            } else {
              if (!runtimeResolution.projectId) {
                throw new Error("shared project app runtime is missing project authority");
              }
              const projectRoot = startSandbox
                ? posix.join(startSandbox.workspaceRoot ?? "", "artifacts", "projects", runtimeResolution.projectId)
                : posix.resolve(session.cwd_path);
              const workspaceRoot = posix.dirname(posix.dirname(posix.dirname(projectRoot)));
              filesystemPolicy = {
                version: AGENT_FILESYSTEM_POLICY_VERSION,
                kind: APP_PROJECT_ONLY_FILESYSTEM_POLICY,
                projectRoot,
                temporaryRoot: runnerAppFilesystemTemporaryRoot(workspaceRoot, session.id),
                runtimeReadExecuteRoots,
                authReadRoots: [],
              };
            }
            if (startSandbox) {
              await (runtimeDeps.pushWorkspaceToSandbox ?? pushWorkspaceToSandbox)(startSandbox, session.cwd_path, {
                ...(filesystemPolicy ? { sandboxProjectRoot: agentFilesystemPolicyWorkingRoot(filesystemPolicy) } : {}),
              });
            }
            if (vercelAppSandbox) {
              const preStartAtMs = Date.now();
              const keepalive = planAppRuntimeIdleKeepalive({
                nowMs: preStartAtMs,
                startedAtMs: preStartAtMs,
                idleStopMs: taskVmIdleDestroyMs,
              });
              try {
                const coverage =
                  keepalive.action === "keep_alive"
                    ? await (runtimeDeps.ensureSandboxTimeoutCoverage ?? ensureSandboxTimeoutCoverage)(
                        vercelAppSandbox,
                        keepalive.targetRemainingMs,
                        Date.now,
                        keepalive.targetRemainingMs,
                        keepalive.targetRemainingMs,
                        keepalive.maximumProviderDeadlineMs,
                      )
                    : null;
                timeoutKeepaliveConfirmedBeforeStart = coverage?.covered === true;
              } catch {
                timeoutKeepaliveConfirmedBeforeStart = false;
              }
            }
          }
        } catch (err) {
          await releaseFailedStartLeaseIfIdle(null);
          throw err;
        }
      }
      // A failed startup phase (install/setup/app/health) must still answer with
      // the captured status: the manager retains the record — including the
      // drained phase logs — after the throw, and that is the only place the
      // failure output exists. Validation/NotFound errors keep their 4xx path.
      let startFailure: string | null = null;
      let vercelReceiptInspection: VercelAppRuntimeReceiptInspection | null = null;
      let snapshotStorageMonthlyUsd: number | null | undefined;
      let status: AgentDevServerStatus;
      if (parsed.action === "start") {
        try {
          if (reusedExistingStatus) {
            status = reusedExistingStatus;
          } else {
            const previewProjectId = vercelAppSandbox ? projectTreeId : null;
            await releaseRelaunchedProjectPreview(previewProjectId);
            status = await manager.start({
              sessionId: session.id,
              cwdPath: session.cwd_path,
              sandbox: startSandbox,
              ...(previewProjectId
                ? { config: await loadProjectDevServerConfig(previewProjectId, session.cwd_path, session.id) }
                : {}),
              ...(filesystemPolicy ? { filesystemPolicy, requireFilesystemConfinement: true } : {}),
            });
            if (status.state === "running") await recordProjectPreview(previewProjectId, status.config);
          }
        } catch (err) {
          if (err instanceof WorkerError) {
            await releaseFailedStartLeaseIfIdle(null);
            throw err;
          }
          startFailure = err instanceof Error ? err.message : "App startup failed";
          status = await manager.status(session.id, session.cwd_path);
        }
      } else {
        if (parsed.action === "stop") {
          stopRegisteredAppRuntimeTimeoutKeepalive(session.task_id);
          // Retire first: even uncertain provider cleanup cannot leave a
          // branded hostname serving a surviving command.
          if (runtimeDeps.vercelAppDomainStore) {
            await runtimeDeps.vercelAppDomainStore.retireTask(session.task_id, "stopped");
          }
        }
        if ((parsed.action === "status" || parsed.action === "config") && useVercelAppRuntime) {
          const [receiptInspection, snapshotSizeBytes] = await Promise.all([
            inspectVercelAppRuntimeReceipt(session),
            parsed.action === "status"
              ? inspectVercelAppSnapshotStorage(session).catch((error: unknown) => {
                  // Storage cost is display-only. Provider metadata/OIDC outages
                  // must not hide the authoritative app lifecycle status.
                  log.warn("snapshot storage estimate unavailable", {
                    task_id: session.task_id,
                    error_type: error instanceof Error ? error.name : "unknown",
                  });
                  return null;
                })
              : Promise.resolve(undefined),
          ]);
          vercelReceiptInspection = receiptInspection;
          if (snapshotSizeBytes !== undefined) {
            snapshotStorageMonthlyUsd = estimateVercelSnapshotStorageMonthlyUsd(snapshotSizeBytes);
          }
        }
        const vercelSandbox =
          useVercelAppRuntime && parsed.action === "stop" ? await resolveVercelAppSandboxIfPresent(session) : null;
        if (parsed.action === "stop") {
          if (vercelSandbox) {
            const receipt = await vercelSandbox.readAppRuntimeReceipt(session.task_id);
            const taskSessions = receipt ? await localVercelTaskSessions(session.task_id) : [];
            const localStatuses = await Promise.all(
              taskSessions.map(async (candidate) => ({
                status: await manager.status(candidate.id, candidate.cwdPath),
              })),
            );
            const localOwnsReceipt =
              receipt !== null &&
              localStatuses.some(
                ({ status }) => status.state === "running" && status.devServerProcessId === receipt.cmdId,
              );
            if (receipt && !localOwnsReceipt) {
              const command = await vercelSandbox.getAppCommand(receipt.cmdId);
              if (command.exitCode === null) await terminateAgentDevServerDetachedCommand(command);
            }
            if (receipt && localOwnsReceipt) {
              await manager.stopTaskSessions(taskSessions);
              status = await manager.status(session.id, session.cwd_path);
            } else {
              status = await manager.stop(session.id, session.cwd_path);
            }
            if (receipt) {
              await vercelSandbox.removeAppRuntimeReceipt(session.task_id);
            }
            await forgetProjectPreview(projectTreeId);
          } else {
            status = await manager.stop(session.id, session.cwd_path);
          }
        } else {
          const localStatus = await manager.status(session.id, session.cwd_path);
          status = useVercelAppRuntime
            ? await reconcileVercelAppStatus(localStatus, vercelReceiptInspection)
            : localStatus;
          if (useVercelAppRuntime && status.state !== "running" && vercelReceiptInspection?.running) {
            relaunchedPreview = await findRelaunchedProjectPreview(projectTreeId);
            if (relaunchedPreview) status = relaunchedProjectPreviewStatus(status, relaunchedPreview);
          }
        }
      }

      // The in-memory record captures config at start time, but the workspace
      // file may be newer (user or agent edited app runtime config). Overlay
      // next-start config while top-level command/install_command stays what
      // actually ran. preview_path is a viewer target, so update the derived URL
      // without changing the running app's host/port.
      const diskConfig = await loadProjectDevServerConfig(
        useVercelAppRuntime ? projectTreeId : null,
        session.cwd_path,
        session.id,
        { ifAwake: true },
      );
      if (
        status.config.devCommand !== diskConfig.devCommand ||
        status.config.installCommand !== diskConfig.installCommand ||
        status.config.previewPath !== diskConfig.previewPath
      ) {
        const url =
          status.config.previewPath === diskConfig.previewPath
            ? status.config.url
            : buildLocalDevServerUrl({
                host: status.config.host,
                port: status.config.port,
                path: diskConfig.previewPath,
              });
        status = {
          ...status,
          url,
          config: {
            ...status.config,
            devCommand: diskConfig.devCommand,
            installCommand: diskConfig.installCommand,
            previewPath: diskConfig.previewPath,
            url,
          },
        };
      }

      if (parsed.action === "start" && !startFailure && activeRuntime) {
        const gatewayUrl = await previewGatewayUrl(req, activeRuntime, status.config.previewPath);
        await runtimeDeps.runtimeServerStore?.updateActiveAttachment({
          serverId: activeRuntime.server.id,
          expectedLeaseOwner: session.task_id,
          publicPort: status.config.port,
          startCommand: status.command,
          devServerProcessId: status.devServerProcessId,
          previewUrl: gatewayUrl,
          lastHealthcheckAt: new Date(),
          lastLogCursor: null,
        });
        if (gatewayUrl) status = { ...status, url: gatewayUrl, config: { ...status.config, url: gatewayUrl } };
      }
      if (parsed.action === "start" && startFailure && activeRuntime && !status.devServerProcessId) {
        // AgentDevServerManager tears down partial startup before rethrowing;
        // combine its status with the authoritative attachment before release.
        await releaseFailedStartLeaseIfIdle(status.devServerProcessId);
      }
      if (parsed.action === "stop" && activeRuntime) {
        // The local manager only tracks the app if THIS worker started it; after a
        // restart (or from another worker) the record is gone and manager.stop is a
        // no-op, leaking the Droplet process. Kill it by the id on the attachment
        // first. Only clear DB state if the kill succeeded (or nothing was running)
        // — a failed kill keeps the id so a later stop/reconcile can retry.
        const remoteCmdId = activeRuntime.attachment.dev_server_process_id;
        const killed = remoteCmdId ? await killRemoteDevServer(activeRuntime.server, remoteCmdId) : true;
        if (killed) {
          await runtimeDeps.runtimeServerStore?.releaseDevServerLease({
            serverId: activeRuntime.server.id,
            teamId: activeRuntime.server.team_id,
            projectId: activeRuntime.server.project_id,
            taskId: session.task_id,
          });
        } else {
          remoteKillFailed = true;
        }
      }
      if (parsed.action === "status" || parsed.action === "config") {
        // config responses reconcile like status: a PUT from a worker that did
        // not start the app must not report "stopped" for a running remote app
        // (the UI would stop polling on that).
        status = await reconcileRemoteStatus(req, status, activeRuntime);
      }

      // The app's public domain URL (free subdomain / custom domain — the same
      // rows project settings manage for static publishing). START provisions the
      // project's free subdomain on first use; polls only look one up. Never fail
      // the runtime action over domain provisioning — the gateway URL still works.
      let publicUrl: string | null = null;
      let publicState: "unallocated" | "offline" | "live" | "retired" = "unallocated";
      let receiptStartedAt: string | null = null;
      if (relaunchedPreview && status.state === "running") {
        // No manager command and no receipt: the relaunched preview is the
        // project VM's, found again by its record on every status and start.
        const handle = vercelAppSandbox ?? (await resolveVercelAppSandboxIfPresent(session));
        publicUrl = handle ? await handle.getAppPublicUrl(status.config.port).catch(() => null) : null;
      } else if (vercelAppSandbox && status.state === "running") {
        let receiptWritten = false;
        receiptStartedAt = status.startedAt ?? new Date().toISOString();
        try {
          await vercelAppSandbox.writeAppRuntimeReceipt(session.task_id, {
            cmdId: status.devServerProcessId ?? "",
            port: status.config.port,
            startedAt: receiptStartedAt,
          });
          receiptWritten = true;
          publicUrl = await vercelAppSandbox.publishAppPort(status.config.port);
        } catch (error) {
          let managerStopError: unknown = null;
          try {
            const stopped = await manager.stop(session.id, session.cwd_path);
            if (stopped.state === "running") {
              managerStopError = new Error("Vercel app manager did not confirm command termination");
            }
          } catch (stopError) {
            managerStopError = stopError;
          }

          if (managerStopError && !receiptWritten) {
            // A failed receipt write leaves no durable task-owned recovery
            // handle. Recover the exact command id supplied by the manager
            // before allowing this error to escape.
            let providerRecoveryError: unknown = null;
            try {
              const cmdId = status.devServerProcessId;
              if (!cmdId) throw new Error("Vercel app command identity is unavailable for recovery");
              const command = await vercelAppSandbox.getAppCommand(cmdId);
              if (command.exitCode === null) await terminateAgentDevServerDetachedCommand(command);
            } catch (recoveryError) {
              providerRecoveryError = recoveryError;
            }
            if (providerRecoveryError) {
              throw new AggregateError(
                [error, managerStopError, providerRecoveryError],
                "Vercel app receipt write and command recovery failed",
              );
            }
            throw error;
          }

          if (managerStopError) {
            // Once the task receipt exists it is the only cross-worker command
            // authority. Retain it on uncertain termination so the next locked
            // start/stop can recover the exact command instead of orphaning it.
            throw new AggregateError([error, managerStopError], "Vercel app publication cleanup was not confirmed");
          }

          if (receiptWritten) {
            try {
              await vercelAppSandbox.removeAppRuntimeReceipt(session.task_id);
            } catch (removeError) {
              throw new AggregateError([error, removeError], "Vercel app publication receipt cleanup failed");
            }
          }
          throw error;
        }
      }
      if (parsed.action === "start" && vercelAppSandbox && status.state === "running") {
        const startedAtMs = status.startedAt ? Date.parse(status.startedAt) : Date.now();
        const keepalive = planAppRuntimeIdleKeepalive({
          nowMs: Date.now(),
          startedAtMs,
          idleStopMs: taskVmIdleDestroyMs,
        });
        try {
          const coverage =
            keepalive.action === "keep_alive"
              ? await (runtimeDeps.ensureSandboxTimeoutCoverage ?? ensureSandboxTimeoutCoverage)(
                  vercelAppSandbox,
                  keepalive.targetRemainingMs,
                  Date.now,
                  keepalive.targetRemainingMs,
                  keepalive.targetRemainingMs,
                  keepalive.maximumProviderDeadlineMs,
                )
              : null;
          if (!timeoutKeepaliveConfirmedBeforeStart || !coverage?.covered) {
            throw new Error("provider timeout coverage was not confirmed");
          }
        } catch (error) {
          status = {
            ...status,
            logs: [
              ...status.logs,
              {
                stream: "system",
                // Shown in the app's own log stream, so it drops the internal
                // code prefix; the cause is already recorded in the warning below.
                text: "The app started, but its sandbox keepalive could not be confirmed — it may stop sooner than expected.",
                ts: new Date().toISOString(),
              },
            ],
          };
          log.warn("app runtime start timeout extension failed", {
            task_id: session.task_id,
            session_id: session.id,
            error_type: error instanceof Error ? error.name : "unknown",
          });
        }
        const confirmedStartedAtMs = Date.parse(receiptStartedAt ?? status.startedAt ?? new Date().toISOString());
        const registerKeepalive = reusedExistingApp
          ? ensureRegisteredAppRuntimeTimeoutKeepalive
          : replaceRegisteredAppRuntimeTimeoutKeepalive;
        registerKeepalive({
          taskId: session.task_id,
          startedAtMs: confirmedStartedAtMs,
          idleStopMs: taskVmIdleDestroyMs,
          sandbox: vercelAppSandbox,
          withLock: runtimeDeps.withVercelAppTaskLock ?? ((_, operation) => operation()),
          onError: (error) =>
            log.warn("app runtime timeout keepalive failed", {
              task_id: session.task_id,
              error_type: error instanceof Error ? error.name : "unknown",
            }),
        });
      }
      if (
        (parsed.action === "status" || parsed.action === "config") &&
        vercelReceiptInspection?.publicUrl &&
        status.state === "running"
      ) {
        publicUrl = vercelReceiptInspection.publicUrl;
      }
      if (parsed.action === "start" && !vercelAppSandbox && useVercelAppRuntime && status.state === "running") {
        const attached = await resolveVercelAppSandboxIfPresent(session);
        if (attached) publicUrl = await attached.getAppPublicUrl(status.config.port);
      }
      if (activeRuntime) {
        try {
          const hostname =
            parsed.action === "start" && !startFailure
              ? await ensureProjectAppHostname(pool, activeRuntime.server.project_id)
              : status.state === "running"
                ? await findProjectAppHostname(pool, activeRuntime.server.project_id)
                : null;
          publicUrl = hostname ? projectAppPublicUrl(hostname) : null;
        } catch (err) {
          log.warn("project app domain resolution failed", {
            project_id: activeRuntime.server.project_id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (useVercelAppRuntime && status.state === "running" && publicUrl) {
        const confirmPublic = runtimeDeps.confirmVercelAppPublicUrl ?? confirmVercelAppPublicUrl;
        const routeReady =
          parsed.action === "start"
            ? // Start waits out a cold start, so it must not be pinned to the
              // single-attempt `confirm` seam; overriding it here would discard
              // the remaining-budget attempt that lets a slow app report ready.
              await (runtimeDeps.waitForVercelAppPublicUrl ?? waitForVercelAppPublicUrl)(
                publicUrl,
                status.config.healthPath,
                runtimeDeps.confirmVercelAppPublicUrl ? { confirm: confirmPublic } : {},
              )
            : await confirmPublic(publicUrl, status.config.healthPath);
        if (!routeReady) {
          publicUrl = null;
          if (parsed.action === "start" && !startFailure) startFailure = DEV_SERVER_PUBLIC_PREVIEW_NOT_READY;
        }
      }

      // A successful Vercel start receives one fresh append-only branded host.
      // The provider route is never exposed as public_url once this switch is on.
      if (useVercelAppRuntime && vercelPublicEmissionEnabled && runtimeDeps.vercelAppDomainStore) {
        const existing = await runtimeDeps.vercelAppDomainStore.findByTask(session.task_id);
        if (existing) {
          publicUrl = `https://${existing.hostname}/`;
          const inspectionMatches = Boolean(
            vercelReceiptInspection?.running &&
              vercelReceiptInspection.publicUrl &&
              vercelReceiptInspection.providerSessionId === existing.providerSessionId &&
              vercelReceiptInspection.receipt?.cmdId === existing.receiptCmdId &&
              vercelReceiptInspection.receipt.port === existing.port &&
              Date.parse(existing.expiresAt) > Date.now(),
          );
          publicState = existing.state === "retired" ? "retired" : inspectionMatches ? "live" : "offline";
        }
        if (
          parsed.action === "start" &&
          !startFailure &&
          status.state === "running" &&
          vercelAppSandbox &&
          status.devServerProcessId
        ) {
          const owner = await pool.query<{ team_id: string; project_id: string; project_name: string }>(
            `SELECT t.team_id, t.project_id, p.name AS project_name FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=$1`,
            [session.task_id],
          );
          const authority = owner.rows[0];
          const providerSessionId = vercelAppSandbox.runtimeSessionId;
          try {
            if (!authority || !providerSessionId) {
              throw new Error("Public app allocation authority is unavailable");
            }
            const deadline = vercelAppSandbox.getTimeoutSnapshot?.()?.confirmedDeadlineMs;
            if (!deadline || !Number.isFinite(deadline) || deadline <= Date.now()) {
              throw new Error("Provider app expiry is not confirmed");
            }
            // The link lives as long as the app: its keepalive holds the VM to
            // the unattended cap from start, past the deadline confirmed now.
            // Every request still fences on the exact session and receipt, so
            // a VM that stops sooner retires the link then.
            const startedAtMs = Date.parse(receiptStartedAt ?? status.startedAt ?? "");
            const expiresAtMs = Number.isFinite(startedAtMs)
              ? Math.max(deadline, startedAtMs + APP_RUNTIME_MAX_UNATTENDED_MS)
              : deadline;
            const allocated = await runtimeDeps.vercelAppDomainStore.allocateAndActivate({
              teamId: authority.team_id,
              projectId: authority.project_id,
              taskId: session.task_id,
              projectName: authority.project_name,
              sandboxName: vercelAppSandbox.name,
              providerSessionId,
              receiptCmdId: status.devServerProcessId,
              port: status.config.port,
              expiresAt: new Date(expiresAtMs),
            });
            publicUrl = vercelAppPublicUrl(allocated.hostname);
            publicState = "live";
          } catch (error) {
            // A running provider command without an authoritative branded
            // binding is not a successful public start; clean up the exact
            // command before removing its durable receipt. If termination is
            // uncertain, preserve that receipt so a later locked operation can
            // still recover the exact command.
            let cleanupError: unknown = null;
            try {
              const stopped = await manager.stop(session.id, session.cwd_path);
              if (stopped.state === "running") {
                cleanupError = new Error("Vercel app manager did not confirm command termination");
              }
            } catch (caught) {
              cleanupError = caught;
            }
            if (!cleanupError) {
              try {
                await vercelAppSandbox.removeAppRuntimeReceipt(session.task_id);
              } catch (caught) {
                cleanupError = caught;
              }
            }
            if (cleanupError) {
              throw new AggregateError([error, cleanupError], "Public app allocation cleanup was not confirmed");
            }
            startFailure = error instanceof Error ? error.message : "Public app allocation failed";
            publicUrl = null;
            publicState = "unallocated";
          }
        }
      }

      // A loopback URL inside the Vercel microVM is not a browser preview.
      // Keep the command's honest running state, but expose no route until the
      // provider confirms the exact public URL for this task receipt.
      if (useVercelAppRuntime && status.state === "running" && !publicUrl) {
        status = { ...status, url: "", config: { ...status.config, url: "" } };
      }

      // Provider URLs are never part of the public contract. They may be used
      // above for readiness checks, but only an allocated branded row can be
      // serialized to callers and the agent tool.
      if (useVercelAppRuntime && (!vercelPublicEmissionEnabled || !publicUrl?.endsWith(BRANDED_APP_URL_SUFFIX))) {
        publicUrl = null;
        if (publicState === "live") publicState = "unallocated";
      }

      if (startFailure) {
        return jsonResponse({
          dev_server: serializeAgentDevServerStatus(
            await withPreviewGateway(req, status, activeRuntime),
            publicUrl,
            publicState,
            snapshotStorageMonthlyUsd,
          ),
          start_failed: true,
          code: DEV_SERVER_START_FAILED_CODE,
          error: startFailure,
        });
      }
      if (remoteKillFailed) {
        return jsonResponse({
          dev_server: serializeAgentDevServerStatus(
            await withPreviewGateway(req, status, activeRuntime),
            publicUrl,
            publicState,
            snapshotStorageMonthlyUsd,
          ),
          remote_kill_failed: true,
        });
      }
      return jsonResponse({
        dev_server: serializeAgentDevServerStatus(
          await withPreviewGateway(req, status, activeRuntime),
          publicUrl,
          publicState,
          snapshotStorageMonthlyUsd,
        ),
      });
    };

    if (useVercelAppRuntime && parsed.action !== "config") {
      try {
        return await withVercelAppTaskLock(session.task_id, () => runResolvedAction(activeRuntime));
      } catch (error) {
        if (error instanceof VercelAppTaskBusyError) return devServerOperationBusyResponse();
        if (error instanceof VercelAppRuntimeReceiptInvalidError) {
          return runtimeNotReadyResponse("Vercel app runtime state cannot be verified");
        }
        throw error;
      }
    }
    if ((parsed.action === "start" || parsed.action === "stop") && activeRuntime && runtimeDeps.runtimeServerStore) {
      const locked = await runtimeDeps.runtimeServerStore.withDevServerOperationLock(
        activeRuntime.server.project_id,
        async () => {
          // The caller may have waited behind a prior start/stop. Re-read under
          // the project lock so it acts on that operation's current process id,
          // not the attachment snapshot observed before lock acquisition.
          const refreshed = await resolveActiveRuntime(session, runtimeResolution.projectTarget);
          if (refreshed.scopeMismatch) return runtimeScopeMismatchResponse();
          const refreshedRunnerNotReadyReason = runnerNotReadyReason(refreshed);
          if (refreshedRunnerNotReadyReason) return runtimeNotReadyResponse(refreshedRunnerNotReadyReason);
          if (!refreshed.activeRuntime) {
            const unusableReason = await resolveUnusableDigitalOceanReason(session);
            return runtimeNotReadyResponse(unusableReason ?? "DigitalOcean runtime attachment is no longer active");
          }
          return runResolvedAction(refreshed.activeRuntime);
        },
      );
      return locked.outcome === "busy" ? devServerOperationBusyResponse() : locked.value;
    }
    return runResolvedAction(activeRuntime);
  };
}

function serializeAgentDevServerStatus(
  status: AgentDevServerStatus,
  publicUrl: string | null = null,
  publicState: "unallocated" | "offline" | "live" | "retired" = "unallocated",
  snapshotStorageMonthlyUsd?: number | null,
) {
  return {
    session_id: status.sessionId,
    state: status.state,
    public_url: publicUrl,
    public_state: publicState,
    ...(snapshotStorageMonthlyUsd === undefined ? {} : { snapshot_storage_monthly_usd: snapshotStorageMonthlyUsd }),
    config: {
      install_command: status.config.installCommand,
      setup_commands: status.config.setupCommands.map((command) => ({
        name: command.name,
        command: command.command,
      })),
      dev_command: status.config.devCommand,
      services: status.config.services.map((service) => ({
        name: service.name,
        start_command: service.startCommand,
        ready_command: service.readyCommand,
        stop_command: service.stopCommand,
      })),
      verify_commands: status.config.verifyCommands.map((command) => ({
        name: command.name,
        command: command.command,
      })),
      port: status.config.port,
      host: status.config.host,
      health_path: status.config.healthPath,
      preview_path: status.config.previewPath,
      url: status.config.url,
    },
    command: status.command,
    install_command: status.installCommand,
    dev_server_process_id: status.devServerProcessId,
    phase_results: status.phaseResults.map((phase) => ({
      kind: phase.kind,
      name: phase.name,
      state: phase.state,
      started_at: phase.startedAt,
      finished_at: phase.finishedAt,
      exit_code: phase.exitCode,
    })),
    cwd_path: status.cwdPath,
    url: status.url,
    started_at: status.startedAt,
    exited_at: status.exitedAt,
    exit_code: status.exitCode,
    signal_code: status.signalCode,
    logs: status.logs.map((line) => ({
      stream: line.stream,
      text: line.text,
      ts: line.ts,
    })),
  };
}
