import { describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { UnauthorizedError, ValidationError } from "@/shared/index.ts";
import { withErrorHandler } from "../../middleware/error-handler.ts";
import { createServer } from "../../server.ts";
import { buildServerRouteEntries } from "../../server-route-entries.ts";
import {
  createPushSubscriptionRoutes,
  PUSH_SUBSCRIPTION_ENDPOINT_MAX_LENGTH,
  parsePushSubscriptionDeleteInput,
  parsePushSubscriptionPostInput,
} from "../push-subscriptions.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/fake-route-token";
const P256DH = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0x11)]).toString("base64url");
const AUTH = Buffer.alloc(16, 0x22).toString("base64url");
const ALLOW = { check: async () => null };
const ctx: AuthContext = {
  userId: USER_ID,
  email: "private@example.test",
  name: "Private",
  userRole: "user",
  sessionToken: "private-session-token",
  teamId: null,
  teamName: null,
  teamRole: null,
};

function postRequest(body: unknown): Request {
  return new Request("http://test/push-subscriptions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function validBody(endpoint = ENDPOINT, hidePreview?: boolean) {
  return {
    endpoint,
    keys: { p256dh: P256DH, auth: AUTH },
    user_agent: "fake-browser",
    ...(hidePreview === undefined ? {} : { hide_preview: hidePreview }),
  };
}

describe("push subscription input boundary", () => {
  test("accepts only the strict POST capability shape", () => {
    expect(parsePushSubscriptionPostInput(validBody())).toEqual({
      endpoint: ENDPOINT,
      p256dh: P256DH,
      auth: AUTH,
      userAgent: "fake-browser",
      hidePreview: false,
    });
    expect(parsePushSubscriptionPostInput(validBody(ENDPOINT, true))).toEqual(
      expect.objectContaining({ hidePreview: true }),
    );
    for (const invalid of [
      null,
      {},
      { ...validBody(), user_id: USER_ID },
      { ...validBody(), session_id: SESSION_ID },
      { ...validBody(), keys: { p256dh: "x", auth: "y", extra: "z" } },
      { ...validBody(), keys: { p256dh: "x" } },
      { ...validBody(), keys: { p256dh: { nested: true }, auth: "y" } },
      { ...validBody(), keys: { p256dh: Buffer.alloc(65).toString("base64url"), auth: AUTH } },
      { ...validBody(), keys: { p256dh: P256DH, auth: Buffer.alloc(15).toString("base64url") } },
      { ...validBody(), keys: { p256dh: `${P256DH}=`, auth: AUTH } },
      { ...validBody(), endpoint: "https://fcm.googleapis.com.evil.test/fake" },
      { ...validBody(), endpoint: " " },
      { ...validBody(), hide_preview: "true" },
      { ...validBody(), enabled: true },
    ]) {
      expect(() => parsePushSubscriptionPostInput(invalid)).toThrow(ValidationError);
    }
  });

  test("DELETE accepts a bounded stored endpoint after allowlist drift but no identity or nested fields", () => {
    const oldEndpoint = "https://retired-push.example.test/subscription/fake";
    expect(parsePushSubscriptionDeleteInput({ endpoint: oldEndpoint })).toEqual({ endpoint: oldEndpoint });
    for (const invalid of [
      {},
      { endpoint: "" },
      { endpoint: oldEndpoint, user_id: USER_ID },
      { endpoint: { value: oldEndpoint } },
    ]) {
      expect(() => parsePushSubscriptionDeleteInput(invalid)).toThrow(ValidationError);
    }
  });
});

describe("push subscription route behavior", () => {
  test("resolves the live server-owned session, atomically rebinds, resets failures, and evicts after 20", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const client = {
      query: async <T>(sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes("SELECT id FROM users")) return { rows: [{ id: USER_ID }] as T[], rowCount: 1 };
        if (sql.includes("FROM sessions s")) return { rows: [{ id: SESSION_ID }] as T[], rowCount: 1 };
        return { rows: [] as T[], rowCount: 1 };
      },
      release: () => undefined,
    };
    const pool = { connect: async () => client, query: async () => ({ rows: [], rowCount: 0 }) };
    const limiterKeys: string[] = [];
    const response = await createPushSubscriptionRoutes(pool as never, {
      check: async (key: string) => {
        limiterKeys.push(key);
        return null;
      },
    }).create(postRequest(validBody(ENDPOINT, true)), ctx);

    expect(response.status).toBe(204);
    expect(limiterKeys).toEqual([USER_ID]);
    expect(calls.map((call) => call.sql)).toEqual([
      "BEGIN",
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      expect.stringContaining("SELECT id FROM users"),
      expect.stringContaining("FROM sessions s"),
      expect.stringContaining("INSERT INTO push_subscriptions"),
      expect.stringContaining("DELETE FROM push_subscriptions"),
      "COMMIT",
    ]);
    expect(calls[1]?.params).toEqual(["push-subscriptions:write-v1"]);
    expect(calls[2]?.params).toEqual([USER_ID]);
    expect(calls[2]?.sql).toContain("FOR UPDATE");
    expect(calls[3]?.params).toEqual([USER_ID, ctx.sessionToken]);
    expect(calls[3]?.sql).toContain("FOR KEY SHARE");
    expect(calls[4]?.params).toEqual([USER_ID, SESSION_ID, ENDPOINT, P256DH, AUTH, "fake-browser", true]);
    expect(calls[4]?.sql).toContain("ON CONFLICT (endpoint) DO UPDATE");
    expect(calls[4]?.sql).toContain("user_id = EXCLUDED.user_id");
    expect(calls[4]?.sql).toContain("failure_count = 0");
    expect(calls[4]?.sql).toContain("hide_preview = EXCLUDED.hide_preview");
    expect(calls[4]?.sql).not.toContain("RETURNING");
    expect(calls[5]?.params).toEqual([USER_ID, 20]);
    expect(calls[5]?.sql).toContain("ORDER BY last_used_at DESC, created_at DESC, id DESC");
  });

  test("fails closed and rolls back when the authenticated session is no longer live", async () => {
    const calls: string[] = [];
    const client = {
      query: async <T>(sql: string) => {
        calls.push(sql);
        if (sql.includes("SELECT id FROM users")) return { rows: [{ id: USER_ID }] as T[], rowCount: 1 };
        return { rows: [] as T[], rowCount: 0 };
      },
      release: () => undefined,
    };
    const promise = createPushSubscriptionRoutes({ connect: async () => client } as never, ALLOW).create(
      postRequest(validBody()),
      ctx,
    );
    await expect(promise).rejects.toBeInstanceOf(UnauthorizedError);
    expect(calls).toEqual([
      "BEGIN",
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      expect.stringContaining("SELECT id FROM users"),
      expect.stringContaining("FROM sessions s"),
      "ROLLBACK",
    ]);
  });

  test("rate-limits by authenticated user before subscription queries", async () => {
    let connects = 0;
    const response = await createPushSubscriptionRoutes({ connect: async () => (connects += 1) } as never, {
      check: async () => new Response(null, { status: 429 }),
    }).create(new Request("http://test/push-subscriptions", { method: "POST", body: "not-json" }), ctx);
    expect(response.status).toBe(429);
    expect(connects).toBe(0);
  });

  test("uses one aggregate user bucket even when endpoints rotate", async () => {
    const keys: string[] = [];
    let connects = 0;
    const routes = createPushSubscriptionRoutes(
      {
        connect: async () => {
          connects += 1;
          throw new Error("first allowed request stops after limiter proof");
        },
      } as never,
      {
        check: async (key: string) => {
          keys.push(key);
          return keys.length > 1 ? new Response(null, { status: 429 }) : null;
        },
      },
    );
    await expect(routes.create(postRequest(validBody()), ctx)).rejects.toMatchObject({ code: "DATABASE_ERROR" });
    const second = await routes.create(
      postRequest(validBody("https://web.push.apple.com/synthetic-rotated-endpoint")),
      ctx,
    );
    expect(second.status).toBe(429);
    expect(keys).toEqual([USER_ID, USER_ID]);
    expect(connects).toBe(1);
  });

  test("deletes only the authenticated owner's row and returns indistinguishable 204", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    };
    const oldEndpoint = "https://retired-push.example.test/subscription/fake";
    const response = await createPushSubscriptionRoutes(pool as never, ALLOW).remove(
      new Request("http://test/push-subscriptions", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint: oldEndpoint }),
      }),
      ctx,
    );
    expect(response.status).toBe(204);
    expect(calls).toEqual([
      {
        sql: "DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2",
        params: [oldEndpoint, USER_ID],
      },
    ]);
  });

  test("does not spend the POST user limiter on DELETE", async () => {
    let checks = 0;
    const routes = createPushSubscriptionRoutes({ query: async () => ({ rows: [], rowCount: 0 }) } as never, {
      check: async () => {
        checks += 1;
        return new Response(null, { status: 429 });
      },
    });
    const response = await routes.remove(
      new Request("http://test/push-subscriptions", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint: ENDPOINT }),
      }),
      ctx,
    );
    expect(response.status).toBe(204);
    expect(checks).toBe(0);
  });

  test("maps unknown database failures to a secret-free response and log", async () => {
    const sentinelEndpoint = "https://fcm.googleapis.com/fcm/send/SECRET-ENDPOINT-SENTINEL";
    const sentinelP256dh = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0x33)]).toString("base64url");
    const sentinelAuth = Buffer.alloc(16, 0x44).toString("base64url");
    const sentinelAgent = "SECRET-AGENT-SENTINEL";
    const client = {
      query: async <T>(sql: string) => {
        if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [] as T[], rowCount: 0 };
        if (sql.includes("SELECT id FROM users")) return { rows: [{ id: USER_ID }] as T[], rowCount: 1 };
        if (sql.includes("FROM sessions s")) return { rows: [{ id: SESSION_ID }] as T[], rowCount: 1 };
        throw new Error(`${sentinelEndpoint} ${sentinelP256dh} ${sentinelAuth} ${sentinelAgent}`);
      },
      release: () => undefined,
    };
    let stderr = "";
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr += String(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      const handler = withErrorHandler((req) =>
        createPushSubscriptionRoutes({ connect: async () => client } as never, ALLOW).create(req, ctx),
      );
      const response = await handler(
        postRequest({
          endpoint: sentinelEndpoint,
          keys: { p256dh: sentinelP256dh, auth: sentinelAuth },
          user_agent: sentinelAgent,
        }),
      );
      const surface = `${await response.text()} ${stderr}`;
      expect(response.status).toBe(500);
      expect(surface).toContain("Push subscription operation failed");
      for (const sentinel of [sentinelEndpoint, sentinelP256dh, sentinelAuth, sentinelAgent]) {
        expect(surface).not.toContain(sentinel);
      }
    } finally {
      process.stderr.write = originalWrite;
    }
  });
});

describe("push subscription dispatch", () => {
  test("registers only exact authenticated POST and DELETE routes", () => {
    const create = () => new Response(null, { status: 204 });
    const remove = () => new Response(null, { status: 204 });
    const entries = buildServerRouteEntries({
      wrappedCreatePushSubscription: create,
      wrappedDeletePushSubscription: remove,
    }).flatMap((entry) => {
      if (!entry) return [];
      return entry.id.startsWith("push-subscriptions.") ? [entry] : [];
    });
    expect(entries).toEqual([
      expect.objectContaining({
        id: "push-subscriptions.create",
        method: "POST",
        path: "/push-subscriptions",
        access: "auth",
        handler: create,
      }),
      expect.objectContaining({
        id: "push-subscriptions.delete",
        method: "DELETE",
        path: "/push-subscriptions",
        access: "auth",
        handler: remove,
      }),
    ]);
  });

  test("dispatches through real server auth and rejects unauthenticated, nested, and wrong-method requests", async () => {
    const client = {
      query: async <T>(sql: string) => {
        if (sql.includes("SELECT id FROM users")) return { rows: [{ id: USER_ID }] as T[], rowCount: 1 };
        if (sql.includes("FROM sessions s")) return { rows: [{ id: SESSION_ID }] as T[], rowCount: 1 };
        return { rows: [] as T[], rowCount: 1 };
      },
      release: () => undefined,
    };
    const pool = {
      connect: async () => client,
      query: async <T>(sql: string) => {
        if (sql.includes("FROM sessions s")) {
          return {
            rows: [
              {
                user_id: USER_ID,
                email: "private@example.test",
                name: "Private",
                user_role: "user",
                avatar_url: null,
                team_id: null,
                team_name: null,
                team_role: null,
              },
            ] as T[],
            rowCount: 1,
          };
        }
        return { rows: [] as T[], rowCount: 0 };
      },
    };
    const server = createServer({
      pool: pool as never,
      redis: {} as never,
      eventBus: { emit: async () => {}, subscribe: () => () => {}, shutdown: async () => {} } as never,
      eventStore: { append: async () => {}, getEvents: async () => [] } as never,
      port: 0,
      requireAuth: true,
    });
    const request = (path: string, method = "POST", auth = true) =>
      new Request(`http://test${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(auth ? { Authorization: `Bearer ${ctx.sessionToken}` } : {}),
        },
        body: method === "POST" || method === "DELETE" ? JSON.stringify(validBody()) : undefined,
      });
    try {
      expect((await server.server.fetch(request("/push-subscriptions"))).status).toBe(204);
      const endpointPrefix = "https://fcm.googleapis.com/";
      const maxEndpoint = `${endpointPrefix}${"x".repeat(PUSH_SUBSCRIPTION_ENDPOINT_MAX_LENGTH - endpointPrefix.length)}`;
      const maxBody = { endpoint: maxEndpoint, keys: { p256dh: P256DH, auth: AUTH } };
      expect(
        (
          await fetch(new URL("/push-subscriptions", server.server.url), {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctx.sessionToken}` },
            body: JSON.stringify(maxBody),
          })
        ).status,
      ).toBe(204);
      expect(
        (
          await fetch(new URL("/push-subscriptions", server.server.url), {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctx.sessionToken}` },
            body: JSON.stringify({ ...maxBody, endpoint: `${maxEndpoint}x` }),
          })
        ).status,
      ).toBe(400);
      expect((await server.server.fetch(request("/push-subscriptions", "POST", false))).status).toBe(401);
      expect((await server.server.fetch(request("/push-subscriptions/nested"))).status).toBe(404);
      expect((await server.server.fetch(request("/push-subscriptions", "GET"))).status).toBe(404);
    } finally {
      await server.stop();
    }
  });

  test("keeps POST and DELETE behind withAuth even when the server-wide auth flag is false", async () => {
    let authQueries = 0;
    let routeConnects = 0;
    let deletes = 0;
    const pool = {
      connect: async () => {
        routeConnects += 1;
        throw new Error("route must not run");
      },
      query: async <T>(sql: string) => {
        if (sql.includes("FROM sessions s")) authQueries += 1;
        if (sql.includes("DELETE FROM push_subscriptions")) deletes += 1;
        return { rows: [] as T[], rowCount: 0 };
      },
    };
    const server = createServer({
      pool: pool as never,
      redis: {} as never,
      eventBus: { emit: async () => {}, subscribe: () => () => {}, shutdown: async () => {} } as never,
      eventStore: { append: async () => {}, getEvents: async () => [] } as never,
      port: 0,
      requireAuth: false,
    });
    const request = (method: "POST" | "DELETE", token?: string) =>
      new Request("http://test/push-subscriptions", {
        method,
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(method === "POST" ? validBody() : { endpoint: ENDPOINT }),
      });
    try {
      expect((await server.server.fetch(request("POST"))).status).toBe(401);
      expect((await server.server.fetch(request("DELETE"))).status).toBe(401);
      expect(authQueries).toBe(0);
      expect((await server.server.fetch(request("POST", "bad-token"))).status).toBe(401);
      expect((await server.server.fetch(request("DELETE", "bad-token"))).status).toBe(401);
      expect(authQueries).toBe(2);
      expect(routeConnects).toBe(0);
      expect(deletes).toBe(0);
    } finally {
      await server.stop();
    }
  });
});
