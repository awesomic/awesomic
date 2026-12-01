import { CANONICAL_VIDEO_GENERATE_TOOL_NAME, VIDEO_STUDIO_TOOL_NAMES } from "@/agent/capabilities/video-studio-tool.ts";
import { readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectEventBus } from "@/events/project-event-bus.ts";
import { RUNTIME_TOKEN_PREFIX } from "@/runtime/runtime-token-store.ts";
import { RUNTIME_TOKEN_AUDIENCE_VIDEO_STUDIO, runtimeServerName } from "@/runtime/runtime-wire.ts";
import { WorkerError } from "@/shared/index.ts";
import {
  createDbCanonicalVideoGenerateExecutor,
  createDbVideoStudioToolExecutor,
  parseAndExecuteCanonicalVideoStudioBrokerAction,
  parseAndExecuteVideoStudioBrokerAction,
} from "@/tools/mcp-video-studio.ts";
import {
  generatedMediaIdentitySchema,
  VIDEO_STUDIO_LIST_TOOLS_ACTION,
  VIDEO_STUDIO_PROXY_PREFIX,
  VIDEO_STUDIO_READ_RESULT_ACTION,
  VIDEO_STUDIO_RESULT_HEADER,
} from "@/video-studio/agent-broker-contract.ts";
import { readAcceptedGeneratedMedia } from "@/video-studio/canonical-generation-result.ts";
import { recordBroker5xx } from "../metrics.ts";
import { runtimeProxySessionIdFromRequest, type VerifyRuntimeProxyToken } from "./handler.ts";
import { type ProxyRateLimiter, proxyRateLimiter, proxyRateLimitKey } from "./rate-limit.ts";
import { isSandboxTokenRevoked, validateSandboxTokenWithScope } from "./tokens.ts";

const BEARER_RE = /^Bearer\s+(.+)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEGACY_ACTIONS = new Set<string>(Object.values(VIDEO_STUDIO_TOOL_NAMES));
const ALLOWED_ACTIONS = new Set<string>([...LEGACY_ACTIONS, CANONICAL_VIDEO_GENERATE_TOOL_NAME]);
/** Broker requests carry an action name plus small tool arguments (prompts,
 *  paths, ids); media bytes only ever flow outbound. Anything larger is
 *  rejected before it is buffered or parsed. */
const VIDEO_STUDIO_PROXY_MAX_BODY_BYTES = 256 * 1024;
/**
 * A sandboxed agent reaches this broker through Cloudflare, which answers 524
 * when the origin sends no response for 100 s: a longer video was cut there
 * while it kept generating, and the agent started it over as a new generation.
 * Past this the broker answers "still generating", and an identical call
 * collects the same job (`enqueueCanonicalVideoGeneration`).
 */
export const CANONICAL_VIDEO_BROKER_ANSWER_WITHIN_MS = 75_000;

export interface VideoStudioProxyDeps {
  pool: PgPool;
  eventBus?: ProjectEventBus;
  rateLimiter?: ProxyRateLimiter;
  verifyRuntimeToken?: VerifyRuntimeProxyToken;
}

function json(value: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

async function sessionScopeFromToken(
  token: string,
  expectedSessionId: string | null,
  verifyRuntimeToken: VerifyRuntimeProxyToken | undefined,
): Promise<{ sandboxName: string; sessionId: string } | null> {
  if (token.startsWith(RUNTIME_TOKEN_PREFIX)) {
    if (!verifyRuntimeToken || !expectedSessionId) return null;
    const verified = await verifyRuntimeToken({
      token,
      audience: RUNTIME_TOKEN_AUDIENCE_VIDEO_STUDIO,
      sessionId: expectedSessionId,
    });
    if (!verified.ok || !verified.sessionId) return null;
    return { sandboxName: runtimeServerName(verified.serverId), sessionId: verified.sessionId };
  }
  const validated = validateSandboxTokenWithScope(token);
  if (!validated || (await isSandboxTokenRevoked(token))) return null;
  return { sandboxName: validated.sandboxName, sessionId: validated.runScope };
}

export async function handleVideoStudioProxy(req: Request, deps: VideoStudioProxyDeps): Promise<Response> {
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  const token = BEARER_RE.exec(req.headers.get("Authorization") ?? "")?.[1] ?? null;
  if (!token) return json({ error: "missing token" }, 401);
  const scope = await sessionScopeFromToken(token, runtimeProxySessionIdFromRequest(req), deps.verifyRuntimeToken);
  if (!scope) return json({ error: "invalid token" }, 401);
  if (!UUID_RE.test(scope.sessionId)) return json({ error: "token not scoped to a session" }, 403);

  const decision = await (deps.rateLimiter ?? proxyRateLimiter).check(
    proxyRateLimitKey(scope.sandboxName, scope.sessionId),
  );
  if (!decision.allowed) {
    return json({ error: "rate limit exceeded" }, 429, {
      "Retry-After": String(Math.ceil(decision.retryAfterMs / 1000)),
    });
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody<Record<string, unknown>>(req, { maxBytes: VIDEO_STUDIO_PROXY_MAX_BODY_BYTES });
  } catch (error) {
    if (error instanceof WorkerError && error.statusCode === 413) {
      return json({ error: "request body too large" }, 413);
    }
    return json({ error: "invalid json" }, 400);
  }
  if (
    typeof body.action !== "string" ||
    (!ALLOWED_ACTIONS.has(body.action) &&
      body.action !== VIDEO_STUDIO_LIST_TOOLS_ACTION &&
      body.action !== VIDEO_STUDIO_READ_RESULT_ACTION)
  ) {
    return json({ error: "invalid action" }, 400);
  }

  const session = await deps.pool.query<{ task_id: string }>(`SELECT task_id FROM agent_sessions WHERE id = $1`, [
    scope.sessionId,
  ]);
  const taskId = session.rows[0]?.task_id;
  if (!taskId) return json({ error: "token session has no task scope" }, 403);

  const task = await deps.pool.query<{ project_id: string | null }>(`SELECT project_id FROM tasks WHERE id = $1`, [
    taskId,
  ]);
  const isCanonicalTask = Boolean(task.rows[0]?.project_id);
  if (body.action === VIDEO_STUDIO_LIST_TOOLS_ACTION) {
    return json(
      {
        tools: isCanonicalTask ? [CANONICAL_VIDEO_GENERATE_TOOL_NAME] : Object.values(VIDEO_STUDIO_TOOL_NAMES),
      },
      200,
    );
  }
  if (isCanonicalTask && LEGACY_ACTIONS.has(body.action)) return json({ error: "invalid action" }, 400);

  try {
    if (body.action === VIDEO_STUDIO_READ_RESULT_ACTION) {
      const identity = generatedMediaIdentitySchema.parse(body.input);
      const accepted = await readAcceptedGeneratedMedia(deps.pool, { sessionId: scope.sessionId, taskId, identity });
      return new Response(new Uint8Array(accepted.bytes), {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(accepted.bytes.length),
          "Cache-Control": "no-store",
          [VIDEO_STUDIO_RESULT_HEADER]: JSON.stringify(accepted.receipt),
        },
      });
    }
    if (body.action === CANONICAL_VIDEO_GENERATE_TOOL_NAME) {
      const executor = createDbCanonicalVideoGenerateExecutor({
        pool: deps.pool,
        taskId,
        sessionId: scope.sessionId,
        answerWithinMs: CANONICAL_VIDEO_BROKER_ANSWER_WITHIN_MS,
      });
      return json(await parseAndExecuteCanonicalVideoStudioBrokerAction(executor, body.action, body.input), 200);
    }
    const executor = createDbVideoStudioToolExecutor({
      pool: deps.pool,
      taskId,
      onGraphUpdated: deps.eventBus
        ? (notification) =>
            deps.eventBus?.publish(notification.videoProjectId, {
              type: "video_graph_updated",
              payload: {
                video_project_id: notification.videoProjectId,
                current_revision: notification.currentRevision,
                focus_shot_id: notification.focusShotId,
              },
            })
        : undefined,
    });
    return json(await parseAndExecuteVideoStudioBrokerAction(executor, body.action, body.input), 200);
  } catch (error) {
    if (error instanceof WorkerError) return json(error.toJSON(), error.statusCode);
    const message = error instanceof Error ? error.message : "video_studio_failed";
    if (error instanceof Error && error.name === "ZodError") return json({ error: message }, 400);
    recordBroker5xx({ route: VIDEO_STUDIO_PROXY_PREFIX, sandbox: scope.sandboxName, status: 500 });
    return json({ error: message }, 500);
  }
}
