/**
 * GET /api/projects/:project_id/events — project-scoped SSE stream.
 *
 * Pushes ephemeral lifecycle events (URL-import status, future
 * project-scoped notifications) without DB persistence. The crawl
 * worker publishes via project-event-bus.
 *
 * No replay: clients that miss an event because they connected late
 * fetch source-of-truth state via GET /projects/:id/url-imports.
 */

import {
  createProjectAccessMiddleware,
  type ProjectAccessContext,
  projectIdFromPath,
} from "@/api/middleware/project-access.ts";
import { createSseAccessChecks, type SseAccessCheck, watchSseAccess } from "@/api/sse-access-revalidation.ts";
import type { UserSseConnectionRegistry } from "@/api/user-sse-connection-registry.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectEventBus, ProjectEventEnvelope } from "@/events/project-event-bus.ts";
import { authorizeTaskAccess } from "@/projects/collaboration.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("project-sse");
const KEEPALIVE_INTERVAL_MS = 10_000;
const PROJECT_EVENTS_PATH = /^\/projects\/([a-f0-9-]{36})\/events/;

/**
 * Inner handler — exported so unit tests can drive the SSE stream
 * without simulating auth. Production routing should go through
 * `createProjectEventsSseHandler` which wraps this in withProjectAccess.
 */
export function buildProjectEventsSseResponse(
  bus: ProjectEventBus,
  req: Request,
  projectId: string,
  userId?: string,
  userConnections?: UserSseConnectionRegistry,
  accessCheck?: SseAccessCheck,
  /** Only for a viewer on the Marketplace grant alone: whether a chat named by an event is theirs to see. */
  canSeeChat?: (taskId: string) => Promise<boolean>,
): Response {
  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      let closed = false;
      let callback: ((env: ProjectEventEnvelope) => void) | null = null;
      // Declared up here so the early-failure path of `cleanup()` (called
      // from the subscribe catch below) doesn't hit a TDZ ReferenceError:
      // the timer is not yet armed when subscribe fails, but the var must
      // exist in scope for `clearInterval(keepaliveTimer)` to run safely.
      let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
      let unregisterUser: (() => void) | null = null;
      let stopAccessWatch: (() => void) | null = null;

      function enqueue(envelope: ProjectEventEnvelope): void {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(envelope)}\n\n`));
        } catch {
          closed = true;
        }
      }
      // An event that names a chat (`payload.task_id`) reaches a talent on the Marketplace
      // grant alone only when that chat is theirs; events without a chat pass. Verdicts are
      // cached per connection until the project's chat list changes, and a chain keeps the
      // stream in publish order while a verdict is read.
      const chatVerdicts = new Map<string, boolean>();
      let pending: Promise<void> = Promise.resolve();
      function send(envelope: ProjectEventEnvelope): void {
        if (!canSeeChat) {
          enqueue(envelope);
          return;
        }
        if (envelope.type === "project_chats_changed") chatVerdicts.clear();
        const taskId = (envelope.payload as { task_id?: unknown } | undefined)?.task_id;
        if (typeof taskId !== "string") {
          pending = pending.then(() => enqueue(envelope));
          return;
        }
        pending = pending.then(async () => {
          let visible = chatVerdicts.get(taskId);
          if (visible === undefined) {
            visible = await canSeeChat(taskId).catch(() => false);
            chatVerdicts.set(taskId, visible);
          }
          if (visible) enqueue(envelope);
        });
      }
      function keepalive(): void {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`:keepalive\n\n`));
        } catch {
          closed = true;
        }
      }
      function cleanup(): void {
        if (closed) return;
        closed = true;
        if (keepaliveTimer) clearInterval(keepaliveTimer);
        stopAccessWatch?.();
        unregisterUser?.();
        unregisterUser = null;
        if (callback) {
          bus
            .unsubscribe(projectId, callback)
            .catch((err) => log.warn("project sse unsubscribe failed", { project_id: projectId, error: String(err) }));
        }
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }

      if (userConnections && userId) {
        unregisterUser = userConnections.register(userId, cleanup);
        if (closed) return;
      }

      controller.enqueue(encoder.encode(`retry: 3000\n\n`));

      callback = send;
      try {
        await bus.subscribe(projectId, callback);
      } catch (err) {
        log.error("project sse subscribe failed", { project_id: projectId, error: String(err) });
        // The subscriber never committed — symmetric cleanup MUST NOT
        // call bus.unsubscribe (which would log a "no such channel"
        // warning and confuse the operator).
        callback = null;
        cleanup();
        return;
      }

      // The client may have gone away while we awaited the subscribe; its abort
      // event has already fired, so arming timers now would leak them.
      if (closed || req.signal.aborted) {
        cleanup();
        return;
      }

      keepaliveTimer = setInterval(keepalive, KEEPALIVE_INTERVAL_MS);
      if (accessCheck) {
        stopAccessWatch = watchSseAccess({ check: accessCheck, onRevoked: cleanup, stream: `project:${projectId}` });
      }
      req.signal.addEventListener("abort", cleanup);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

export function createProjectEventsSseHandler(
  pool: PgPool,
  bus: ProjectEventBus,
  userConnections?: UserSseConnectionRegistry,
) {
  const { withProjectAccess } = createProjectAccessMiddleware(pool);
  const sseAccess = createSseAccessChecks(pool);

  async function handle(req: Request, ctx: ProjectAccessContext): Promise<Response> {
    const canSeeChat =
      ctx.externalTalent !== null
        ? async (taskId: string) => {
            const chat = await pool.query<{ created_by: string | null; team_id: string | null }>(
              "SELECT created_by, team_id FROM tasks WHERE id = $1 AND project_id = $2",
              [taskId, ctx.projectId],
            );
            const row = chat.rows[0];
            if (!row) return false;
            return authorizeTaskAccess(
              pool,
              { id: taskId, createdBy: row.created_by, teamId: row.team_id, projectId: ctx.projectId },
              ctx,
            );
          }
        : undefined;
    return buildProjectEventsSseResponse(
      bus,
      req,
      ctx.projectId,
      ctx.userId,
      userConnections,
      sseAccess.project(ctx, ctx.projectId),
      canSeeChat,
    );
  }

  return withProjectAccess(projectIdFromPath(PROJECT_EVENTS_PATH))(handle);
}
