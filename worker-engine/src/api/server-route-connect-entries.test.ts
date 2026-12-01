import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { createRouteDispatcher, matchRouteEntries } from "./route-registry.ts";
import { hasAuthCredential, unauthorizedResponse } from "./server-request-helpers.ts";
import { buildConnectRouteEntries, createConnectRunDeps } from "./server-route-connect-entries.ts";

process.env.PUBLIC_APP_URL ??= "https://studio.example";
process.env.SOMIC_SECRET_ENC_KEY ??= "connect-route-entry-test-key-000";

describe("connect route registry", () => {

  test("composes paid-run dependencies only when the turn runtime is complete", () => {
    const store = {} as never;
    const queue = {} as never;
    const bus = {} as never;
    expect(createConnectRunDeps({ agentSessionStore: store, agentMessageQueue: queue })).toBeUndefined();
    expect(createConnectRunDeps({ agentSessionStore: store, agentMessageQueue: queue, chatEventBus: bus })).toEqual({
      store,
      queue,
      bus,
      billingService: undefined,
      onUserMessage: undefined,
    });
  });

  test("mounts the raw hosted endpoint and five signed-in management routes", () => {
    const entries = buildConnectRouteEntries({ connectPool: {} as PgPool }).filter(
      (entry) => entry !== false && entry != null,
    );
    expect(entries.map((entry) => [entry.method, entry.path, entry.access])).toEqual([
      [["GET", "POST", "DELETE"], "/mcp", "raw"],
      ["GET", "/connect/keys", "auth"],
      ["POST", "/connect/keys", "auth"],
      ["DELETE", "/connect/keys/:id(uuid)", "auth"],
      ["GET", "/connect/grants", "auth"],
      ["DELETE", "/connect/grants/:id(uuid)", "auth"],
    ]);
    expect(
      matchRouteEntries(entries, {
        method: "DELETE",
        pathname: "/connect/keys/11111111-1111-4111-8111-111111111111",
      })?.params,
    ).toEqual({ id: "11111111-1111-4111-8111-111111111111" });
  });

  test("adds the OAuth public surface without replacing or duplicating signed-in management routes", () => {
    const handler = async () => new Response(null);
    const entries = buildConnectRouteEntries({
      connectPool: {} as PgPool,
      connectOAuthRoutes: {
        options: handler,
        prm: handler,
        prmMcp: handler,
        asMetadata: handler,
        register: handler,
        token: handler,
        revoke: handler,
        authorizeContext: handler,
        consent: handler,
      },
    }).filter((entry) => entry !== false && entry != null);
    const routeKeys = entries.map((entry) => `${entry.method} ${entry.path}`);
    expect(new Set(routeKeys).size).toBe(routeKeys.length);
    expect(routeKeys).toEqual(
      expect.arrayContaining([
        "GET /.well-known/oauth-protected-resource",
        "GET /.well-known/oauth-protected-resource/mcp",
        "GET /.well-known/oauth-authorization-server",
        "POST /connect/oauth/register",
        "POST /connect/oauth/token",
        "POST /connect/oauth/revoke",
        "GET /connect/oauth/authorize-context",
        "POST /connect/oauth/consent",
        "GET /connect/keys",
        "POST /connect/keys",
        "DELETE /connect/keys/:id(uuid)",
        "GET /connect/grants",
        "DELETE /connect/grants/:id(uuid)",
      ]),
    );
  });

  test("dispatches through real session authentication and rejects connect bearers", async () => {
    const pool = {
      async query<T>(sql: string, values: unknown[] = []) {
        if (sql.includes("FROM sessions") && values[0] === "valid-session") {
          return {
            rows: [
              {
                user_id: "11111111-1111-4111-8111-111111111111",
                email: "person@example.test",
                name: "Person",
                avatar_url: null,
                user_role: "user",
                team_id: null,
                team_name: null,
                team_role: null,
                impersonated_by_user_id: null,
                refresh_eligible: false,
              } as T,
            ],
          };
        }
        return { rows: [] as T[] };
      },
    } as unknown as PgPool;
    const dispatcher = createRouteDispatcher({
      entries: buildConnectRouteEntries({ connectPool: pool }),
      hasAuthCredential,
      requireAuth: true,
      unauthorizedResponse,
    });
    const request = (authorization?: string) =>
      new Request("https://studio.example/connect/keys", {
        headers: authorization ? { Authorization: `Bearer ${authorization}` } : undefined,
      });

    expect((await dispatcher.handle(request()))?.status).toBe(401);
    expect((await dispatcher.handle(request("invalid-session")))?.status).toBe(401);
    expect((await dispatcher.handle(request(`awat_${"A".repeat(43)}`)))?.status).toBe(401);
    const valid = await dispatcher.handle(request("valid-session"));
    expect(valid?.status).toBe(200);
    expect(await valid?.json()).toEqual({ keys: [] });
  });
});
