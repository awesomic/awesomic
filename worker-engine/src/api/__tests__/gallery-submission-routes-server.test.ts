import { describe, expect, test } from "bun:test";
import { createRouteDispatcher } from "../route-registry.ts";
import { createServer, type ServerDeps } from "../server.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const TEAM_ID = "22222222-2222-4222-8222-222222222222";
const ITEM_ID = "33333333-3333-4333-8333-333333333333";

async function query<T>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
  if (sql.includes("FROM sessions s") && sql.includes("WHERE s.token = $1") && params[0] === "user-token") {
    const rows = [
      {
        user_id: USER_ID,
        email: "user@example.test",
        name: "User",
        user_role: "user",
        team_id: TEAM_ID,
        team_name: "Team",
        team_role: "owner",
      },
    ];
    return { rows: rows as T[], rowCount: rows.length };
  }
  return { rows: [], rowCount: 0 };
}

function bootServer() {
  const client = { query, release: () => {} };
  return createServer({
    pool: { query, connect: async () => client } as unknown as ServerDeps["pool"],
    redis: {} as unknown as ServerDeps["redis"],
    eventBus: {
      emit: async () => {},
      subscribe: () => () => {},
      shutdown: async () => {},
    } as unknown as ServerDeps["eventBus"],
    eventStore: {
      append: async () => {},
      getEvents: async () => [],
    } as unknown as ServerDeps["eventStore"],
    port: 0,
  });
}

describe("gallery submission routes through the real server", () => {
  const cases: Array<{ method: string; path: string; body?: BodyInit }> = [
    { method: "GET", path: "/me/submissions" },
    { method: "GET", path: `/me/submissions/${ITEM_ID}` },
    { method: "GET", path: `/me/submissions/${ITEM_ID}/files` },
    { method: "GET", path: `/trends/${ITEM_ID}/files` },
    { method: "PATCH", path: `/me/submissions/${ITEM_ID}`, body: "{}" },
    { method: "DELETE", path: `/me/submissions/${ITEM_ID}` },
    { method: "PUT", path: `/me/submissions/${ITEM_ID}/cover`, body: new FormData() },
    { method: "PUT", path: `/me/submissions/${ITEM_ID}/motion`, body: new FormData() },
    { method: "PUT", path: `/me/submissions/${ITEM_ID}/upload`, body: new FormData() },
  ];

  for (const { method, path, body } of cases) {
    test(`${method} ${path.replace(ITEM_ID, ":id")} reaches its handler`, async () => {
      const server = bootServer();
      try {
        const res = await server.server.fetch(
          new Request(`http://test${path}`, { method, body, headers: { Authorization: "Bearer user-token" } }),
        );
        expect(res.status).not.toBe(500);
        expect(res.status).not.toBe(401);
        expect(res.status).toBeLessThan(500);
      } finally {
        server.stop();
      }
    });
  }
});

describe("route dispatcher wiring guard", () => {
  test("refuses to start when a registered route has no handler", () => {
    expect(() =>
      createRouteDispatcher({
        entries: [
          { id: "wired", access: "public", path: "/a", handler: async () => new Response("ok") },
          { id: "unwired", access: "auth", path: "/b", handler: undefined as never },
        ],
        hasAuthCredential: () => true,
        requireAuth: false,
        unauthorizedResponse: () => new Response(null, { status: 401 }),
      }),
    ).toThrow("Route entries without a handler: unwired");
  });
});
