import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { createServer } from "@/api/server.ts";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";
import { loadWebPushConfigFromEnv } from "@/push/web-push-config.ts";
import { createPushConfigRoutes } from "../push-config.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_TOKEN = "push-config-session-token";
const PUBLIC_KEY = "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZI" + "IgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
const PRIVATE_KEY = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"; // gitleaks:allow — published RFC 8291 test vector
const DB_REACHABLE = await isDbReachable();

function enabledConfig() {
  return loadWebPushConfigFromEnv({
    PUSH_NOTIFICATIONS_ENABLED: "true",
    VAPID_PUBLIC_KEY: PUBLIC_KEY,
    VAPID_PRIVATE_KEY: PRIVATE_KEY,
  });
}

describe("push config route", () => {
  test("returns only the public browser contract", async () => {
    const enabled = await createPushConfigRoutes(enabledConfig()).get();
    const surface = await enabled.clone().text();
    expect(await enabled.json()).toEqual({ enabled: true, application_server_key: PUBLIC_KEY });
    expect(surface).not.toContain(PRIVATE_KEY);

    const disabled = await createPushConfigRoutes(loadWebPushConfigFromEnv({})).get();
    expect(await disabled.json()).toEqual({ enabled: false, application_server_key: null });
  });

  test("mounts only exact authenticated GET", () => {
    const get = () => new Response("ok");
    const entries = buildServerRouteEntries({ wrappedGetPushConfig: get }).flatMap((entry) =>
      entry && entry.id === "push-config.get" ? [entry] : [],
    );
    expect(entries).toEqual([
      expect.objectContaining({
        id: "push-config.get",
        method: "GET",
        path: "/push-config",
        access: "auth",
        handler: get,
      }),
    ]);
  });

  test("uses real dispatch/auth and stays protected when requireAuth is false", async () => {
    const originalOpenRouterKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "test-openrouter-key";
    try {
      for (const requireAuth of [true, false]) {
        const pool = {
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
          requireAuth,
          webPushConfig: enabledConfig(),
        });
        try {
          const authorized = await server.server.fetch(
            new Request("http://test/push-config", { headers: { Authorization: `Bearer ${SESSION_TOKEN}` } }),
          );
          expect(authorized.status).toBe(200);
          expect(await authorized.json()).toEqual({ enabled: true, application_server_key: PUBLIC_KEY });
          expect((await server.server.fetch(new Request("http://test/push-config"))).status).toBe(401);
          expect(
            (
              await server.server.fetch(
                new Request("http://test/push-config/nested", {
                  headers: { Authorization: `Bearer ${SESSION_TOKEN}` },
                }),
              )
            ).status,
          ).toBe(404);
          expect(
            (
              await server.server.fetch(
                new Request("http://test/push-config", {
                  method: "POST",
                  headers: { Authorization: `Bearer ${SESSION_TOKEN}` },
                }),
              )
            ).status,
          ).toBe(404);
        } finally {
          await server.stop();
        }
      }
    } finally {
      if (originalOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = originalOpenRouterKey;
    }
  });

  test.skipIf(!DB_REACHABLE)(
    "authenticates the public config route against real PostgreSQL session state",
    async () => {
      const pool = await getTestPool();
      const userId = randomUUID();
      const sessionId = randomUUID();
      const sessionToken = `push-config-${randomUUID()}`;
      await pool.query("INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'hash')", [
        userId,
        `${userId}@example.test`,
      ]);
      await pool.query("INSERT INTO sessions (id, user_id, token) VALUES ($1, $2, $3)", [
        sessionId,
        userId,
        sessionToken,
      ]);
      const originalOpenRouterKey = process.env.OPENROUTER_API_KEY;
      process.env.OPENROUTER_API_KEY = "test-openrouter-key";
      const server = createServer({
        pool,
        redis: {} as never,
        eventBus: { emit: async () => {}, subscribe: () => () => {}, shutdown: async () => {} } as never,
        eventStore: { append: async () => {}, getEvents: async () => [] } as never,
        port: 0,
        requireAuth: false,
        webPushConfig: enabledConfig(),
      });
      try {
        const response = await server.server.fetch(
          new Request("http://test/push-config", { headers: { Authorization: `Bearer ${sessionToken}` } }),
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ enabled: true, application_server_key: PUBLIC_KEY });
      } finally {
        await server.stop();
        await pool.query("DELETE FROM users WHERE id = $1", [userId]);
        if (originalOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
        else process.env.OPENROUTER_API_KEY = originalOpenRouterKey;
      }
    },
  );
});
