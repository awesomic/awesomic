import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";
import { LOCAL_DEV_AUTH_SHORTCUTS_ENV } from "@/auth/local-dev-auth-shortcuts.ts";
import type { PgPool } from "@/db/pool.ts";
import { createDevLoginAsHandler, UI_AUTH_TOKEN_STORAGE_KEY, UI_CACHED_USER_STORAGE_KEY } from "../dev-login-as.ts";

const USER_ID = "22222222-2222-4222-8222-222222222222";
const EMAIL = "dev-login-target@test.local";
const TOKEN = "deadbeefcafe";

describe("GET /dev/login-as/:identifier", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalAppUrl = process.env.PUBLIC_APP_URL;
  const originalLocalFlag = process.env[LOCAL_DEV_AUTH_SHORTCUTS_ENV];

  beforeEach(() => {
    process.env[LOCAL_DEV_AUTH_SHORTCUTS_ENV] = "true";
  });

  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalAppUrl === undefined) delete process.env.PUBLIC_APP_URL;
    else process.env.PUBLIC_APP_URL = originalAppUrl;
    if (originalLocalFlag === undefined) delete process.env[LOCAL_DEV_AUTH_SHORTCUTS_ENV];
    else process.env[LOCAL_DEV_AUTH_SHORTCUTS_ENV] = originalLocalFlag;
  });

  function makeHarness() {
    const lookups: Array<{ sql: string; params: unknown[] }> = [];
    const issued: string[] = [];
    const methods: string[] = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        lookups.push({ sql, params });
        const [value] = params as [string];
        const byId = sql.includes("WHERE id = $1") && value === USER_ID;
        const byEmail = sql.includes("WHERE email = $1") && value === EMAIL;
        return { rows: byId || byEmail ? [{ id: USER_ID }] : [], rowCount: byId || byEmail ? 1 : 0 };
      },
    } as unknown as PgPool;
    const handler = createDevLoginAsHandler({
      pool,
      issueSession: async (_req, userId, method) => {
        issued.push(userId);
        methods.push(method);
        return new Response(JSON.stringify({ token: TOKEN, user: { id: userId } }), {
          status: 200,
          headers: { "Content-Type": "application/json", "Set-Cookie": `somic_session=${TOKEN}; HttpOnly; Path=/` },
        });
      },
    });
    const wrapped = withErrorHandler(handler);
    const handle = (segment: string) => wrapped(new Request(`http://localhost:3000/dev/login-as/${segment}`));
    return { handle, lookups, issued, methods };
  }

  async function expectSignedIn(res: Response, target = "/"): Promise<void> {
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Set-Cookie")).toStartWith(`somic_session=${TOKEN};`);
    const html = await res.text();
    expect(html).toContain(`localStorage.setItem("${UI_AUTH_TOKEN_STORAGE_KEY}", "${TOKEN}");`);
    expect(html).toContain(`localStorage.removeItem("${UI_CACHED_USER_STORAGE_KEY}");`);
    expect(html).toContain(`location.replace("${target}");`);
  }

  test("signs in by email and sends the browser to the app root (relative, so it works behind the Vite proxy)", async () => {
    delete process.env.NODE_ENV;
    const { handle, issued, methods } = makeHarness();
    await expectSignedIn(await handle(encodeURIComponent(EMAIL)));
    expect(issued).toEqual([USER_ID]);
    // The issuer records the sign-in as a dev login (`user_sign_ins.method`).
    expect(methods).toEqual(["dev_login"]);
  });

  test("looks up email case-insensitively and only among enabled users", async () => {
    delete process.env.NODE_ENV;
    const { handle, lookups } = makeHarness();
    await expectSignedIn(await handle(encodeURIComponent(EMAIL.toUpperCase())));
    expect(lookups[0]?.sql).toContain("disabled = FALSE");
    expect(lookups[0]?.params).toEqual([EMAIL]);
  });

  test("signs in by user id", async () => {
    delete process.env.NODE_ENV;
    const { handle, lookups } = makeHarness();
    await expectSignedIn(await handle(USER_ID));
    expect(lookups[0]?.sql).toContain("WHERE id = $1");
  });

  test("sends the browser to PUBLIC_APP_URL when configured", async () => {
    delete process.env.NODE_ENV;
    process.env.PUBLIC_APP_URL = "http://studio.localhost:5266/";
    const { handle } = makeHarness();
    await expectSignedIn(await handle(USER_ID), "http://studio.localhost:5266/");
  });

  test("returns 404 for an unknown identifier without issuing a session", async () => {
    delete process.env.NODE_ENV;
    const { handle, issued } = makeHarness();
    expect((await handle("nobody%40test.local")).status).toBe(404);
    expect((await handle("33333333-3333-4333-8333-333333333333")).status).toBe(404);
    expect(issued).toEqual([]);
  });

  test("returns 400 for a malformed URL segment instead of crashing", async () => {
    delete process.env.NODE_ENV;
    const { handle, issued } = makeHarness();
    expect((await handle("%ZZ")).status).toBe(400);
    expect(issued).toEqual([]);
  });

  test("returns 404 outside production when the local checkout did not opt in", async () => {
    delete process.env.NODE_ENV;
    delete process.env[LOCAL_DEV_AUTH_SHORTCUTS_ENV];
    const { handle, issued } = makeHarness();
    const res = await handle(encodeURIComponent(EMAIL));
    expect(res.status).toBe(404);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(issued).toEqual([]);
  });

  test("returns 404 in production even when the handler is reachable", async () => {
    process.env.NODE_ENV = "production";
    const { handle, issued } = makeHarness();
    const res = await handle(encodeURIComponent(EMAIL));
    expect(res.status).toBe(404);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(issued).toEqual([]);
  });

  test("storage keys match the UI's storage-keys module", async () => {
    const uiKeys = await Bun.file(new URL("../../../../../ui/src/lib/storage-keys.ts", import.meta.url)).text();
    expect(uiKeys).toContain(`authToken: "${UI_AUTH_TOKEN_STORAGE_KEY}"`);
    expect(uiKeys).toContain(`cachedUser: "${UI_CACHED_USER_STORAGE_KEY}"`);
  });
});

describe("dev sign-in route registration", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalLocalFlag = process.env[LOCAL_DEV_AUTH_SHORTCUTS_ENV];

  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalLocalFlag === undefined) delete process.env[LOCAL_DEV_AUTH_SHORTCUTS_ENV];
    else process.env[LOCAL_DEV_AUTH_SHORTCUTS_ENV] = originalLocalFlag;
  });

  function devLoginEntries(): RouteEntry[] {
    const handler = async () => new Response(null);
    // buildServerRouteEntries references handlers by name; the Proxy supplies the one under test.
    const scope = new Proxy(
      { wrappedDevLoginAs: handler },
      { get: (t, p) => (p in t ? (t as Record<string, unknown>)[p as string] : undefined) },
    );
    return (buildServerRouteEntries(scope as never).filter(Boolean) as RouteEntry[]).filter(
      (entry) => entry.id === "auth.dev-login-as",
    );
  }

  test("mounts GET /dev/login-as/:identifier only for a checkout that opts in", () => {
    delete process.env.NODE_ENV;
    process.env[LOCAL_DEV_AUTH_SHORTCUTS_ENV] = "true";
    expect(devLoginEntries().map((entry) => [entry.method, entry.path])).toEqual([
      ["GET", "/dev/login-as/:identifier"],
    ]);

    delete process.env[LOCAL_DEV_AUTH_SHORTCUTS_ENV];
    expect(devLoginEntries()).toEqual([]);

    process.env[LOCAL_DEV_AUTH_SHORTCUTS_ENV] = "true";
    process.env.NODE_ENV = "production";
    expect(devLoginEntries()).toEqual([]);
  });
});
