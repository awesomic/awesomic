import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { QueueManager } from "@/queue/queue-manager.ts";
import { createServerOperationalHandlers } from "../server-operational-handlers";

describe("server operational handlers", () => {
  test("keeps readiness closed while runtime admission is pending", async () => {
    const pool = {
      connect: async () => ({ query: async () => ({ rows: [] }), release: () => undefined }),
    } as unknown as PgPool;
    const redis = { ping: async () => "PONG" };
    const queueManager = { getStats: async () => ({}) } as unknown as QueueManager;
    const withAuth = (handler: (req: Request, ctx: never) => Promise<Response>) => (req: Request) =>
      handler(req, {} as never);
    const handlers = createServerOperationalHandlers({
      pool,
      redis: redis as never,
      queueManager,
      runtimeAdmissionReady: () => false,
      withAuth,
    });

    const response = await handlers.readyHandler(new Request("http://worker.test/ready"));

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ready: false, reason: "runtime admission pending" });
    expect(typeof handlers.healthHandler).toBe("function");
    expect(typeof handlers.metricsHandler).toBe("function");
    expect(typeof handlers.queueStatsHandler).toBe("function");
  });

  function handlersFor(userRole: "user" | "admin") {
    const pool = {
      connect: async () => ({ query: async () => ({ rows: [] }), release: () => undefined }),
    } as unknown as PgPool;
    const queueManager = { getStats: async () => ({ pending: 0 }) } as unknown as QueueManager;
    const withAuth = (handler: (req: Request, ctx: never) => Promise<Response>) => (req: Request) =>
      handler(req, { userId: "u1", userRole, teamId: "t1", teamRole: "owner" } as never);
    return createServerOperationalHandlers({
      pool,
      redis: { ping: async () => "PONG" } as never,
      queueManager,
      withAuth,
    });
  }

  // Queue depth and spend totals describe every customer at once, so only a
  // platform admin reads them — a team owner is still just one customer.
  test.each([
    ["/metrics", "metricsHandler"],
    ["/queue/stats", "queueStatsHandler"],
  ] as const)("%s refuses a signed-in user who is not a platform admin", async (path, key) => {
    const handler = handlersFor("user")[key];
    const response = await handler!(new Request(`http://worker.test${path}`));
    expect(response.status).toBe(403);
  });

  test("/queue/stats answers a platform admin", async () => {
    const response = await handlersFor("admin").queueStatsHandler!(new Request("http://worker.test/queue/stats"));
    expect(response.status).toBe(200);
  });
});
