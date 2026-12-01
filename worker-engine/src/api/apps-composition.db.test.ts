import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { getTestPool, getTestRedis, isDbReachable, isRedisReachable } from "@/__tests__/setup.ts";
import { startFakeComposio } from "@/apps/testing/fake-composio.ts";
import { createAppsComposition } from "./apps-composition.ts";
import type { AuthContext } from "./middleware/auth.ts";
import { createRouteDispatcher } from "./route-registry.ts";
import { createUser, redisForRoutes } from "./routes/__tests__/apps-connect-harness.ts";
import { buildAppsRouteEntries } from "./server-route-apps-entries.ts";

const READY = (await isDbReachable()) && (await isRedisReachable());
const ORIGIN = "http://localhost:5173";

describe.skipIf(!READY)("apps route composition", async () => {
  // Bun still runs a skipped describe's body to collect its tests; connect only when the services are up.
  if (!READY) return;
  const pool = await getTestPool();
  const redis = await redisForRoutes(getTestRedis());
  const person = await createUser(pool, "comp");
  const fake = startFakeComposio({ apiKey: "fake-composio-key" });
  afterAll(async () => {
    fake.stop();
    await pool.query("DELETE FROM users WHERE id = $1", [person.id]);
  });

  function mount(config: Parameters<typeof createAppsComposition>[0]["config"]) {
    const { routeScope } = createAppsComposition({ pool, redis, config });
    const entries = buildAppsRouteEntries(routeScope);
    const dispatcher = createRouteDispatcher<AuthContext>({
      entries,
      hasAuthCredential: (req) => req.headers.has("authorization"),
      requireAuth: true,
      unauthorizedResponse: () => new Response(null, { status: 401 }),
    });
    const call = async (method: string, path: string, init: { auth?: boolean; body?: unknown } = {}) => {
      const response = await dispatcher.handle(
        new Request(`${ORIGIN}${path}`, {
          method,
          headers: {
            Origin: ORIGIN,
            "Content-Type": "application/json",
            ...(init.auth === false ? {} : { Authorization: `Bearer ${person.token}` }),
          },
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        }),
      );
      if (!response) throw new Error(`unmounted ${method} ${path}`);
      return response;
    };
    return { entries, dispatcher, call };
  }

  test("without a Composio key the catalog says disabled and every other apps route is 404", async () => {
    const { call } = mount({ composioApiKey: null, publicAppUrl: ORIGIN });
    const catalog = await call("GET", "/apps/catalog");
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toEqual({ enabled: false });
    const anonymous = await call("GET", "/apps/catalog", { auth: false });
    expect([anonymous.status, await anonymous.json()]).toEqual([200, { enabled: false }]);
    const id = "6f1c0c1e-0000-4000-8000-000000000001";
    for (const [method, path, auth] of [
      ["GET", "/apps/connections", true],
      ["POST", "/apps/connections/start", true],
      ["PATCH", `/apps/connections/${id}`, true],
      ["DELETE", `/apps/connections/${id}`, true],
      ["POST", "/apps/interest", true],
      ["GET", "/apps/interest?toolkits=threads", true],
      ["POST", "/apps/composio/webhook", false],
    ] as const) {
      const body =
        method === "POST" || method === "PATCH"
          ? { toolkits: ["gmail"], toolkit: "threads", return_to: "/apps", enabled: true }
          : undefined;
      expect([method, path, (await call(method, path, { auth, body })).status]).toEqual([method, path, 404]);
    }
    // The Composio family is disabled, but the provider-neutral custom MCP
    // chain remains mounted: invalid state reaches its own dead-end response.
    expect((await call("GET", "/apps/connections/go?handoff=x", { auth: false })).status).not.toBe(404);
    expect((await call("GET", "/apps/connections/callback?state=x", { auth: false })).status).not.toBe(404);
  });

  test("with a key the catalog serves the Verified apps, the preset and coming soon", async () => {
    const { call } = mount({
      composioApiKey: "fake-composio-key",
      composioBaseUrl: fake.url,
      composioWebhookSecret: "s",
      publicAppUrl: ORIGIN,
    });
    const catalog = (await (await call("GET", "/apps/catalog")).json()) as {
      enabled: boolean;
      partner?: unknown;
      verified: Array<{ toolkit: string }>;
      presets: Array<{ id: string }>;
      coming_soon: Array<{ name: string }>;
    };
    expect(catalog.enabled).toBe(true);
    // The connection partner is never named to users.
    expect(catalog.partner).toBeUndefined();
    expect(JSON.stringify(catalog)).not.toMatch(/"Composio"/);
    // Nor in page source or the network panel: logos are Studio paths, never the partner's host.
    expect(JSON.stringify(catalog)).not.toMatch(/composio/i);
    expect(catalog.verified).toHaveLength(16);
    expect(catalog.presets.map((p) => p.id)).toEqual(["google_workspace"]);
    expect(catalog.coming_soon.map((c) => c.name)).toContain("X");
    expect((await call("GET", "/apps/connections")).status).toBe(200);
    const names = (await (await call("GET", "/apps/catalog/names?toolkits=gmail,twitter,nope")).json()) as {
      apps: Array<{ toolkit: string; name: string; logo_url: string }>;
    };
    expect(names.apps.map((app) => [app.toolkit, app.name, app.logo_url])).toEqual([
      ["gmail", "Gmail", "/apps/logos/gmail"],
      ["twitter", "X", "/apps/logos/twitter"],
    ]);
    // The logo route is mounted and public; an unknown toolkit never reaches the upstream.
    expect((await call("GET", "/apps/logos/not_an_app_xyz", { auth: false })).status).toBe(404);
    expect((await call("GET", "/apps/catalog/names?toolkits=Bad%20Slug!")).status).toBe(400);
  });

  test("the iPhone app learns before starting whether the chain can hand off to Safari", async () => {
    const sameOrigin = mount({ composioApiKey: "fake-composio-key", composioBaseUrl: fake.url, publicAppUrl: ORIGIN });
    const local = (await (await sameOrigin.call("GET", "/apps/catalog")).json()) as { ios_handoff_available: boolean };
    expect(local.ios_handoff_available).toBe(false);
    const sameStart = (await (
      await sameOrigin.call("POST", "/apps/connections/start", { body: { toolkits: ["gmail"], return_to: "/apps" } })
    ).json()) as { open_externally: boolean; first_url: string };
    expect(sameStart.open_externally).toBe(false);
    expect(sameStart.first_url.startsWith(`${ORIGIN}/api/apps/connections/go?handoff=`)).toBe(true);

    const handoff = mount({
      composioApiKey: "fake-composio-key",
      composioBaseUrl: fake.url,
      publicAppUrl: ORIGIN,
      appsConnectOrigin: "https://connect.example.test",
    });
    const external = (await (await handoff.call("GET", "/apps/catalog")).json()) as { ios_handoff_available: boolean };
    expect(external.ios_handoff_available).toBe(true);
    const externalStart = (await (
      await handoff.call("POST", "/apps/connections/start", { body: { toolkits: ["gmail"], return_to: "/apps" } })
    ).json()) as { open_externally: boolean; first_url: string };
    expect(externalStart.open_externally).toBe(true);
    expect(externalStart.first_url.startsWith("https://connect.example.test/api/apps/connections/go?handoff=")).toBe(
      true,
    );
  });

  test("signed-in routes need a session; catalog, go, callback and the webhook are public", async () => {
    const { dispatcher, call } = mount({
      composioApiKey: "fake-composio-key",
      composioBaseUrl: fake.url,
      publicAppUrl: ORIGIN,
    });
    const id = "6f1c0c1e-0000-4000-8000-000000000001";
    for (const [method, path] of [
      ["GET", "/apps/connections"],
      ["POST", "/apps/connections/start"],
      ["PATCH", `/apps/connections/${id}`],
      ["DELETE", `/apps/connections/${id}`],
      ["POST", "/apps/interest"],
      ["GET", "/apps/interest?toolkits=threads"],
    ] as const) {
      const body =
        method === "GET" || method === "DELETE"
          ? undefined
          : { toolkits: ["gmail"], toolkit: "threads", enabled: true };
      expect([method, path, (await call(method, path, { auth: false, body })).status]).toEqual([method, path, 401]);
    }
    // The system-browser connected page has no session and still needs app names.
    const catalog = await call("GET", "/apps/catalog", { auth: false });
    expect(catalog.status).toBe(200);
    const body = (await catalog.json()) as { enabled: boolean; verified: Array<{ toolkit: string; name: string }> };
    expect(body.enabled).toBe(true);
    expect(body.verified.find((app) => app.toolkit === "googlecalendar")?.name).toBe("Google Calendar");
    expect(dispatcher.isPublicRequest(new Request(`${ORIGIN}/apps/catalog`))).toBe(true);
    for (const path of ["/apps/connections/go", "/apps/connections/callback"]) {
      expect(dispatcher.isPublicRequest(new Request(`${ORIGIN}${path}`))).toBe(true);
    }
    // The system browser types a handed-off chain's confirmation code without a session.
    expect(dispatcher.isPublicRequest(new Request(`${ORIGIN}/apps/connections/go`, { method: "POST" }))).toBe(true);
    expect(dispatcher.isPublicRequest(new Request(`${ORIGIN}/apps/composio/webhook`, { method: "POST" }))).toBe(true);
    expect(dispatcher.isPublicRequest(new Request(`${ORIGIN}/apps/connections`))).toBe(false);
    // An expired handoff is a plain dead-end page, not an error.
    expect((await call("GET", "/apps/connections/go?handoff=x", { auth: false })).status).toBe(410);
  });


  test("server.ts mounts the family with one composition line", () => {
    const server = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
    expect(server).toContain(
      "...createAppsComposition({ pool: deps.pool, redis: deps.redis, config: serverConfig }).routeScope,",
    );
    const entries = readFileSync(new URL("./server-route-entries.ts", import.meta.url), "utf8");
    expect(entries).toContain("...buildAppsRouteEntries(scope),");
  });
});
