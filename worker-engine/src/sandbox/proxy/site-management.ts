import {
  isGatedSiteManagementAction,
  isSiteManagementAction,
  SITE_MANAGEMENT_ACCESS_VALUES,
  SITE_MANAGEMENT_PROXY_PREFIX,
  SITE_MANAGEMENT_TOOL_NAMES,
  type SiteManagementAccess,
} from "@/agent/capabilities/site-management-broker-contract.ts";
import { createSiteManagementService } from "@/agent/capabilities/site-management-tool.ts";
import type { PgPool } from "@/db/pool.ts";
import { loadProjectFileSyncScope, type ProjectFileSyncScope } from "@/project-files/agent-project-file-sync.ts";
import { RUNTIME_TOKEN_PREFIX } from "@/runtime/runtime-token-store.ts";
import { RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT, runtimeServerName } from "@/runtime/runtime-wire.ts";
import { WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { redactUrlSecretsInText } from "@/shared/redact-url-secrets.ts";
import { recordBroker5xx } from "../metrics.ts";
import {
  createHostSiteManagementFolderSharer,
  type SiteManagementFolderSharer,
  type SiteManagementWorkspaceProjector,
  WORKSPACE_FILE_READ_TIMED_OUT_CODE,
} from "../site-management-workspace-projector.ts";
import type { IdentifyBrokerRequest } from "./broker-request-log.ts";
import { runtimeProxySessionIdFromRequest, type VerifyRuntimeProxyToken } from "./handler.ts";
import { type ProxyRateLimiter, proxyRateLimiter, proxyRateLimitKey } from "./rate-limit.ts";
import { settleBeforeClientGivesUp, stillCompletingBody } from "./still-completing.ts";
import { isSandboxTokenRevokedStrict, validateSandboxTokenWithScope } from "./tokens.ts";

const log = createLogger("site-management-proxy");
const BEARER_RE = /^Bearer\s+(.+)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CALLER_AUTHORITY_KEYS = new Set(["task_id", "session_id", "project_id", "taskId", "sessionId", "projectId"]);
const ACTION_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  [SITE_MANAGEMENT_TOOL_NAMES.status]: new Set(["action"]),
  [SITE_MANAGEMENT_TOOL_NAMES.addOrUpdatePage]: new Set(["action", "file_path", "page_path", "title"]),
  [SITE_MANAGEMENT_TOOL_NAMES.setPageSource]: new Set(["action", "file_path", "page_path"]),
  [SITE_MANAGEMENT_TOOL_NAMES.publish]: new Set(["action", "publish_root"]),
  [SITE_MANAGEMENT_TOOL_NAMES.setAccess]: new Set(["action", "access"]),
  [SITE_MANAGEMENT_TOOL_NAMES.renameLink]: new Set(["action", "slug"]),
};

export interface SiteManagementProxyService {
  siteStatus(): Promise<unknown>;
  addOrUpdatePage(input: { filePath: string; pagePath?: string; title?: string }): Promise<unknown>;
  setPageSource(input: { pagePath: string; filePath: string }): Promise<unknown>;
  publishSite(input?: { publishRoot?: string | null }): Promise<unknown>;
  setSiteAccess(input: { access: SiteManagementAccess }): Promise<unknown>;
  renameSiteLink(input: { slug: string }): Promise<unknown>;
}

export interface SiteManagementProxyDeps {
  pool: PgPool;
  rateLimiter?: ProxyRateLimiter;
  verifyRuntimeToken?: VerifyRuntimeProxyToken;
  loadScope?: typeof loadProjectFileSyncScope;
  projectWorkspaceFile?: SiteManagementWorkspaceProjector;
  /** Test seam; production shares through `createHostSiteManagementFolderSharer`. */
  shareChatFolder?: SiteManagementFolderSharer;
  /** How long a publish may run before the agent is told it is still completing. */
  stillCompletingAfterMs?: number;
  /** Reports the verified caller and its parsed action to `observeBrokerRequest`. */
  identifyRequest?: IdentifyBrokerRequest;
  createService?: (deps: {
    pool: PgPool;
    scope: ProjectFileSyncScope & { projectId: string };
    projectWorkspaceFile?: (path: string) => Promise<Uint8Array | void>;
    shareFolderWithProject?: (folder: string) => Promise<void>;
  }) => SiteManagementProxyService;
}

type ParsedBody = {
  action: string;
  filePath?: string;
  pagePath?: string;
  title?: string;
  publishRoot?: string | null;
  access?: SiteManagementAccess;
  slug?: string;
};

function json(body: unknown, status: number, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function hasCallerAuthority(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasCallerAuthority);
  return Object.entries(value).some(([key, nested]) => CALLER_AUTHORITY_KEYS.has(key) || hasCallerAuthority(nested));
}

function parseBody(raw: unknown): ParsedBody | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  if (typeof body.action !== "string") return null;
  const allowedFields = ACTION_FIELDS[body.action];
  if (!allowedFields || Object.keys(body).some((key) => !allowedFields.has(key))) return null;
  if (
    "file_path" in body &&
    (typeof body.file_path !== "string" || body.file_path.trim().length === 0 || body.file_path.length > 500)
  ) {
    return null;
  }
  if (
    "page_path" in body &&
    (typeof body.page_path !== "string" || body.page_path.trim().length === 0 || body.page_path.length > 200)
  ) {
    return null;
  }
  if (
    "title" in body &&
    (typeof body.title !== "string" || body.title.trim().length === 0 || body.title.length > 160)
  ) {
    return null;
  }
  if (
    "publish_root" in body &&
    body.publish_root !== null &&
    (typeof body.publish_root !== "string" || body.publish_root.trim().length === 0 || body.publish_root.length > 500)
  ) {
    return null;
  }
  if ("access" in body && !(SITE_MANAGEMENT_ACCESS_VALUES as readonly unknown[]).includes(body.access)) {
    return null;
  }
  if ("slug" in body && (typeof body.slug !== "string" || body.slug.trim().length === 0 || body.slug.length > 48)) {
    return null;
  }
  const filePath = typeof body.file_path === "string" ? body.file_path : undefined;
  const pagePath = typeof body.page_path === "string" ? body.page_path : undefined;
  const title = typeof body.title === "string" ? body.title : undefined;
  return {
    action: body.action,
    filePath,
    pagePath,
    title,
    ...(typeof body.access === "string" ? { access: body.access as SiteManagementAccess } : {}),
    ...(typeof body.slug === "string" ? { slug: body.slug } : {}),
    ...(Object.hasOwn(body, "publish_root") ? { publishRoot: body.publish_root as string | null } : {}),
  };
}

function brokerError(message: string, code: string, statusCode: number): Response {
  const error = new WorkerError(message, code, statusCode);
  return json(error.toJSON(), error.statusCode);
}

export async function handleSiteManagementProxy(req: Request, deps: SiteManagementProxyDeps): Promise<Response> {
  let sandboxName = "unknown";
  try {
    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      return brokerError("Invalid JSON request", "SITE_MANAGEMENT_INVALID_REQUEST", 400);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return brokerError("Invalid site management request", "SITE_MANAGEMENT_INVALID_REQUEST", 400);
    }
    const rawBody = raw as Record<string, unknown>;
    if (hasCallerAuthority(rawBody)) {
      return brokerError("Caller-supplied authority is forbidden", "SITE_MANAGEMENT_CALLER_AUTHORITY_FORBIDDEN", 403);
    }
    if (isGatedSiteManagementAction(rawBody.action)) {
      return brokerError("Gated site action is not available to agents", "SITE_MANAGEMENT_GATED_ACTION_FORBIDDEN", 403);
    }
    if (!isSiteManagementAction(rawBody.action)) {
      return brokerError("Unknown site management action", "SITE_MANAGEMENT_UNKNOWN_ACTION", 400);
    }
    const parsed = parseBody(raw);
    if (!parsed) return brokerError("Invalid site management request", "SITE_MANAGEMENT_INVALID_REQUEST", 400);

    const token = BEARER_RE.exec(req.headers.get("Authorization") ?? "")?.[1] ?? null;
    if (!token) return brokerError("Missing site management token", "SITE_MANAGEMENT_AUTH_REQUIRED", 401);

    let sessionId: string;
    let turnId: string;
    let runtimeServerId: string | null = null;
    let runtimeAuthority: { teamId: string; projectId: string | null } | null = null;
    if (token.startsWith(RUNTIME_TOKEN_PREFIX)) {
      const expectedSessionId = runtimeProxySessionIdFromRequest(req);
      if (!deps.verifyRuntimeToken || !expectedSessionId) {
        return brokerError("Invalid site management token", "SITE_MANAGEMENT_INVALID_TOKEN", 401);
      }
      const verified = await deps.verifyRuntimeToken({
        token,
        audience: RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT,
        sessionId: expectedSessionId,
      });
      if (!verified.ok || !verified.sessionId) {
        return brokerError("Invalid site management token", "SITE_MANAGEMENT_INVALID_TOKEN", 401);
      }
      sandboxName = runtimeServerName(verified.serverId);
      runtimeServerId = verified.serverId;
      runtimeAuthority = { teamId: verified.teamId, projectId: verified.projectId };
      sessionId = verified.sessionId;
      turnId = verified.turnId ?? "";
    } else {
      const validated = validateSandboxTokenWithScope(token, RUNTIME_TOKEN_AUDIENCE_SITE_MANAGEMENT);
      if (!validated) return brokerError("Invalid site management token", "SITE_MANAGEMENT_INVALID_TOKEN", 401);
      // Fails closed like the sibling app-runtime broker: an unreadable denylist denies the
      // request, but as a retryable 503 rather than the generic 500 the outer catch would emit.
      let revoked: boolean;
      try {
        revoked = await isSandboxTokenRevokedStrict(token);
      } catch {
        return brokerError(
          "Site management token denylist is unavailable",
          "SITE_MANAGEMENT_DENYLIST_UNAVAILABLE",
          503,
        );
      }
      if (revoked) {
        return brokerError("Site management token revoked", "SITE_MANAGEMENT_TOKEN_REVOKED", 401);
      }
      sandboxName = validated.sandboxName;
      sessionId = validated.runScope;
      turnId = validated.turnScope ?? "";
    }
    if (!UUID_RE.test(sessionId)) {
      return brokerError("Token is not scoped to a session", "SITE_MANAGEMENT_SESSION_SCOPE_REQUIRED", 403);
    }
    // Site changes are made as the person who sent this turn.
    if (!UUID_RE.test(turnId)) {
      return brokerError("Token is not scoped to a turn", "SITE_MANAGEMENT_TURN_SCOPE_REQUIRED", 403);
    }
    deps.identifyRequest?.({ action: parsed.action, sessionId, turnId, sandbox: sandboxName });

    const rate = await (deps.rateLimiter ?? proxyRateLimiter).check(proxyRateLimitKey(sandboxName, sessionId));
    if (!rate.allowed) {
      const error = new WorkerError("Site management rate limit exceeded", "SITE_MANAGEMENT_RATE_LIMITED", 429);
      return json(error.toJSON(), error.statusCode, {
        "Retry-After": String(Math.ceil(rate.retryAfterMs / 1000)),
      });
    }

    const scope = await (deps.loadScope ?? loadProjectFileSyncScope)(deps.pool, { sessionId, messageId: turnId });
    if (!scope.projectId) {
      return brokerError("Site management requires a project-scoped task", "SITE_MANAGEMENT_SCOPE_DENIED", 403);
    }
    if (
      runtimeAuthority &&
      (runtimeAuthority.teamId !== scope.teamId || runtimeAuthority.projectId !== scope.projectId)
    ) {
      return brokerError(
        "Runtime token scope does not match the current project",
        "SITE_MANAGEMENT_SCOPE_MISMATCH",
        403,
      );
    }
    const projectScope = { ...scope, projectId: scope.projectId };
    const shareChatFolder = deps.shareChatFolder ?? createHostSiteManagementFolderSharer();
    const service = (deps.createService ?? createSiteManagementService)({
      pool: deps.pool,
      scope: projectScope,
      shareFolderWithProject: (folder: string) =>
        shareChatFolder({ sandboxName, runtimeServerId, scope: projectScope, folder }),
      ...(deps.projectWorkspaceFile
        ? {
            projectWorkspaceFile: (path: string) =>
              deps.projectWorkspaceFile?.({
                pool: deps.pool,
                sandboxName,
                runtimeServerId,
                scope: { ...scope, projectId: scope.projectId as string },
                path,
              }) ?? Promise.resolve(),
          }
        : {}),
    });
    switch (parsed.action) {
      case SITE_MANAGEMENT_TOOL_NAMES.status:
        return json(await service.siteStatus(), 200);
      case SITE_MANAGEMENT_TOOL_NAMES.addOrUpdatePage:
        if (!parsed.filePath) return brokerError("file_path is required", "SITE_MANAGEMENT_INVALID_REQUEST", 400);
        return json(
          await service.addOrUpdatePage({
            filePath: parsed.filePath,
            ...(parsed.pagePath ? { pagePath: parsed.pagePath } : {}),
            ...(parsed.title ? { title: parsed.title } : {}),
          }),
          200,
        );
      case SITE_MANAGEMENT_TOOL_NAMES.setPageSource:
        if (!parsed.filePath || !parsed.pagePath) {
          return brokerError("file_path and page_path are required", "SITE_MANAGEMENT_INVALID_REQUEST", 400);
        }
        return json(await service.setPageSource({ filePath: parsed.filePath, pagePath: parsed.pagePath }), 200);
      case SITE_MANAGEMENT_TOOL_NAMES.setAccess:
        if (!parsed.access) return brokerError("access is required", "SITE_MANAGEMENT_INVALID_REQUEST", 400);
        return json(await service.setSiteAccess({ access: parsed.access }), 200);
      case SITE_MANAGEMENT_TOOL_NAMES.renameLink:
        if (!parsed.slug) return brokerError("slug is required", "SITE_MANAGEMENT_INVALID_REQUEST", 400);
        return json(await service.renameSiteLink({ slug: parsed.slug }), 200);
      case SITE_MANAGEMENT_TOOL_NAMES.publish: {
        const publishing = service.publishSite(
          parsed.publishRoot === undefined ? {} : { publishRoot: parsed.publishRoot },
        );
        const outcome = await settleBeforeClientGivesUp(
          publishing,
          (error) => {
            if (error) logSiteManagementFailure(sandboxName, error);
            else
              log.info("sandbox site publish finished after the agent was told it was still completing", {
                sandbox: sandboxName,
              });
          },
          deps.stillCompletingAfterMs,
        );
        if (outcome.done) return json(outcome.value, 200);
        return json(
          stillCompletingBody(
            parsed.action,
            outcome.startedAt,
            `Studio is still publishing this site; it was not refused, so do not publish again. Call ${SITE_MANAGEMENT_TOOL_NAMES.status} in about a minute: a site.last_published_at later than started_at means the site is live, a site.last_publish_failure means this publish failed, and if neither shows after two minutes, publish again.`,
          ),
          202,
        );
      }
    }
    return brokerError("Unknown site management action", "SITE_MANAGEMENT_UNKNOWN_ACTION", 400);
  } catch (error) {
    if (error instanceof WorkerError && error.statusCode < 500) return json(error.toJSON(), error.statusCode);
    if (error instanceof WorkerError && AGENT_READABLE_5XX_CODES.has(error.code)) {
      // Still a Studio-side failure: counted and logged with its cause like any 5xx.
      recordBroker5xx({ route: SITE_MANAGEMENT_PROXY_PREFIX, sandbox: sandboxName, status: error.statusCode });
      logSiteManagementFailure(sandboxName, error);
      return json(error.toJSON(), error.statusCode);
    }
    recordBroker5xx({ route: SITE_MANAGEMENT_PROXY_PREFIX, sandbox: sandboxName, status: 500 });
    logSiteManagementFailure(sandboxName, error);
    return brokerError("Site management request failed", "SITE_MANAGEMENT_FAILED", 500);
  }
}

/**
 * The 5xx failures whose whole message Studio wrote for the agent, never a
 * driver's or provider's prose. Every other 5xx keeps the generic envelope.
 */
const AGENT_READABLE_5XX_CODES: ReadonlySet<string> = new Set([WORKSPACE_FILE_READ_TIMED_OUT_CODE]);

/**
 * A publish failing here used to record nothing but the 5xx counter: the
 * reason reached neither the log nor the agent, and `site_publishes` has no
 * row to carry it because several publish paths throw before the INSERT. The
 * response is deliberately unchanged — the agent and the designer still see
 * only "Site management request failed" — while the prose goes to the log,
 * where `captureConsoleIntegration` (`monitoring/sentry.ts`) files it as a
 * Sentry issue. The host lane already logs this; the sandbox lane is the one
 * production actually serves. A publish that fails after the agent was told it
 * is still completing reaches the log the same way.
 */
function logSiteManagementFailure(sandboxName: string, error: unknown): void {
  log.error("sandbox site management request failed", {
    sandbox: sandboxName,
    error_name: error instanceof Error ? error.name : typeof error,
    error_code: error instanceof WorkerError ? error.code : undefined,
    // The cause carries what the message summarizes, such as a sandbox command's stderr.
    err: redactUrlSecretsInText(
      error instanceof Error
        ? `${error.name}: ${error.message}${error.cause === undefined ? "" : ` (cause: ${error.cause instanceof Error ? error.cause.message : String(error.cause)})`}`
        : String(error),
    ),
  });
}
