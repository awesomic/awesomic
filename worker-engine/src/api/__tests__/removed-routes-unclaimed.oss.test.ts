// Public-only test (open-source edition): a route this edition does not mount is simply absent.
// Its path must not fall through to a broader route that stays mounted (a generic id route reading
// "marketplace" as a user id), so the dispatcher matches nothing and the server answers its plain 404.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as routeRegistry from "../route-registry.ts";
import { createServer, type ServerDeps, type ServerInstance } from "../server.ts";

const ID = "00000000-0000-4000-8000-000000004494";
const ADMIN_TOKEN = "admin-token";

/** Paths of routes the export removes, written as a client would call them. */
const REMOVED: ReadonlyArray<readonly [method: string, path: string]> = [
  ["GET", "/admin/users/marketplace"],
  ["PATCH", "/admin/users/marketplace"],
  ["GET", "/admin/marketplace/sign-in-failures"],
  ["GET", "/admin/magic-links"],
  ["POST", `/admin/users/${ID}/impersonate`],
  ["POST", `/admin/users/${ID}/credits`],
  ["PATCH", `/admin/users/${ID}/role`],
  ["GET", `/tasks/${ID}/human-task`],
  ["GET", `/tasks/${ID}/human-timeline`],
  ["GET", `/tasks/${ID}/human-files`],
  ["GET", `/tasks/${ID}/files/${ID}/url`],
  ["GET", `/tasks/${ID}/files/archive-url`],
  ["GET", `/tasks/${ID}/media/${ID}/url`],
  ["GET", `/tasks/${ID}/human-finish`],
  ["GET", `/tasks/${ID}/human-call-slots`],
  ["GET", `/tasks/${ID}/human-rematch`],
  ["GET", `/tasks/${ID}/talent-pack`],
  ["DELETE", `/tasks/${ID}/human-archive`],
];

/** Any property is another stub and any call returns one, so every dep-gated route mounts. */
function stub(): unknown {
  return new Proxy(() => undefined, {
    get(_target, prop) {
      if (prop === "then" || (typeof prop === "symbol" && prop !== Symbol.iterator && prop !== Symbol.asyncIterator)) {
        return undefined;
      }
      if (prop === Symbol.iterator) return function* () {};
      if (prop === Symbol.asyncIterator) return async function* () {};
      return stub();
    },
    apply: () => stub(),
    construct: () => stub() as object,
  });
}

let server: ServerInstance;
let entries: routeRegistry.RouteEntry[] = [];

beforeAll(() => {
  const spy = spyOn(routeRegistry, "createRouteDispatcher");
  // Resolves one platform-admin session; every other statement answers no rows.
  const query = async (sql: string, params: unknown[] = []) =>
    sql.includes("FROM sessions s") && params[0] === ADMIN_TOKEN
      ? {
          rows: [
            {
              user_id: "00000000-0000-4000-8000-000000000004",
              email: "admin@example.test",
              name: "Admin",
              avatar_url: null,
              user_role: "admin",
              team_id: ID,
              team_name: "Team",
              team_role: "owner",
              impersonated_by_user_id: null,
              refresh_eligible: false,
            },
          ],
          rowCount: 1,
        }
      : { rows: [], rowCount: 0 };
  const client = { query, release: () => {} };
  const pool = { query, connect: async () => client };
  const optional = ["projectEventBus", "queueManager", "agentSessionStore", "chatEventBus", "schedulingService"];
  server = createServer({
    ...Object.fromEntries(optional.map((key) => [key, stub()])),
    pool,
    redis: stub(),
    eventBus: stub(),
    eventStore: stub(),
    port: 0,
    requireAuth: true,
  } as unknown as ServerDeps);
  entries = spy.mock.calls.flatMap(([options]) => options.entries.filter(Boolean) as routeRegistry.RouteEntry[]);
  spy.mockRestore();
});

afterAll(async () => {
  await server?.stop();
});

describe("removed routes in the open-source edition", () => {
  test("the route table is the real one", () => {
    expect(entries.length).toBeGreaterThan(100);
    expect(routeRegistry.matchRouteEntries(entries, { method: "GET", pathname: `/admin/users/${ID}` })?.entry.id).toBe(
      "admin.users.get",
    );
    expect(routeRegistry.matchRouteEntries(entries, { method: "GET", pathname: `/tasks/${ID}` })?.entry.id).toBe(
      "tasks.get",
    );
  });

  test("no remaining route claims a removed path", () => {
    const claimed = REMOVED.map(([method, pathname]) => ({
      method,
      pathname,
      route: routeRegistry.matchRouteEntries(entries, { method, pathname })?.entry.id ?? null,
    })).filter((row) => row.route !== null);
    expect(claimed).toEqual([]);
  });

  test("a signed-in admin gets the plain 404 for a removed path", async () => {
    for (const [method, path] of REMOVED) {
      const res = await server.server.fetch(
        new Request(`http://test${path}`, { method, headers: { authorization: `Bearer ${ADMIN_TOKEN}` } }),
      );
      expect({ method, path, status: res.status, marker: res.headers.get("x-oss-edition") }).toEqual({
        method,
        path,
        status: 404,
        marker: null,
      });
    }
  });
});
