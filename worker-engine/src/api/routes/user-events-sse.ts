import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import { reloadAuthContext } from "@/api/middleware/auth.ts";
import { isAccessDenial, watchSseAccess } from "@/api/sse-access-revalidation.ts";
import type { UserSseConnectionRegistry } from "@/api/user-sse-connection-registry.ts";
import { withChatV1Flag } from "@/chat/chat-v1-route-gate.ts";
import type { PgPool } from "@/db/pool.ts";
import type { UserEventBus, UserEventCallback } from "@/events/user-event-bus.ts";
import { USER_EVENTS_READY_TYPE } from "@/shared/user-events-wire.ts";

export function buildUserEventsSseResponse(
  bus: UserEventBus,
  req: Request,
  userId: string,
  options: { accessCheck?: () => Promise<boolean>; connections?: UserSseConnectionRegistry; keepaliveMs?: number } = {},
): Response {
  let close = () => {};
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();
      let closed = false,
        subscribed = false;
      let timer: ReturnType<typeof setInterval> | undefined,
        stopWatch: (() => void) | undefined,
        unregister: (() => void) | undefined;
      const callback: UserEventCallback = (event) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          close();
        }
      };
      close = () => {
        if (closed) return;
        closed = true;
        if (timer) clearInterval(timer);
        stopWatch?.();
        unregister?.();
        req.signal.removeEventListener("abort", close);
        if (subscribed) void bus.unsubscribe(userId, callback).catch(() => {});
        try {
          controller.close();
        } catch {
          /* already cancelled */
        }
      };
      req.signal.addEventListener("abort", close, { once: true });
      if (req.signal.aborted) {
        close();
        return;
      }
      unregister = options.connections?.register(userId, close);
      if (closed) {
        unregister?.();
        return;
      }
      try {
        await bus.subscribe(userId, callback);
        subscribed = true;
      } catch {
        // Close with no bytes: any byte would open the EventSource and let the client's legacy fallback report
        // readiness for a stream that never subscribed. A stream that fails before opening reports `disconnected`.
        close();
        return;
      }
      if (closed) {
        await bus.unsubscribe(userId, callback);
        return;
      }
      // EventSource fires `open` when the first bytes arrive. Send those bytes only
      // after the Redis subscription is ready, so clients can synchronize a REST
      // snapshot with the stream's confirmed readiness.
      controller.enqueue(encoder.encode("retry: 3000\n\n"));
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: USER_EVENTS_READY_TYPE, payload: {} })}\n\n`));
      timer = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(":keepalive\n\n"));
        } catch {
          close();
        }
      }, options.keepaliveMs ?? 10000);
      if (options.accessCheck)
        stopWatch = watchSseAccess({ check: options.accessCheck, onRevoked: close, stream: `user:${userId}` });
    },
    cancel() {
      close();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
/** Mount as GET /me/events through withAuth; server idleTimeout must be 255 seconds. */
export function createUserEventsSseHandler(
  pool: PgPool,
  bus: UserEventBus,
  connections?: UserSseConnectionRegistry,
): AuthHandler {
  const accessCheck = (ctx: AuthContext) => async () => {
    const fresh = await reloadAuthContext(pool, ctx.sessionToken);
    if (!fresh || fresh.userId !== ctx.userId) return false;
    let enabled = false;
    await withChatV1Flag(pool, async () => {
      enabled = true;
      return new Response();
    })(new Request("https://internal/me/events"), fresh).catch((error) => {
      if (!isAccessDenial(error)) throw error;
    });
    return enabled;
  };
  return withChatV1Flag(pool, async (req, ctx) =>
    buildUserEventsSseResponse(bus, req, ctx.userId, { connections, accessCheck: accessCheck(ctx) }),
  );
}
