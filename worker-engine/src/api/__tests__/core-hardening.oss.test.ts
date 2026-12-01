/**
 * Self-host hardening that has no better home: the install route shares the
 * public per-IP limit, a dev stack left on a public host does not hand out
 * logins, and the setup-code file is never served as an artifact.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type Redis from "ioredis";
import { checkPreAuthMutationRateLimit } from "@/api/pre-auth-mutation-rate-limit.ts";
import type { ServerInstance } from "@/api/server.ts";
import { SETUP_CODE_RELATIVE_PATH } from "@/auth/setup-code.ts";
import { getTestPool, isDbReachable, type PgPool, teardownPool } from "../../__tests__/setup.ts";

process.env.OPENROUTER_API_KEY ??= "test-openrouter-key";
const DB_AVAILABLE = await isDbReachable();

describe("install route rate limit", () => {
  test("POST /auth/install passes the shared pre-auth bucket like every public mutation", async () => {
    const checked: string[] = [];
    const limiter = (name: string) => ({
      check: async () => {
        checked.push(name);
        return new Response(null, { status: 429 });
      },
    });
    const res = await checkPreAuthMutationRateLimit(
      new Request("http://test/auth/install", { method: "POST", headers: { "x-forwarded-for": "203.0.113.9" } }),
      "/auth/install",
      { mutation: limiter("mutation"), taskReadReceipt: limiter("receipt") } as never,
      // /auth/install is a public route: no session, so the per-IP mutation bucket applies.
      () => false,
    );
    expect(checked).toEqual(["mutation"]);
    expect(res?.status).toBe(429);
  });
});

let pool: PgPool;
let redis: Redis;
let srv: ServerInstance;
const savedEnv = { NODE_ENV: process.env.NODE_ENV, LOCAL_DEV_AUTH_SHORTCUTS: process.env.LOCAL_DEV_AUTH_SHORTCUTS };

beforeAll(async () => {
  if (!DB_AVAILABLE) return;
  // A dev checkout's flag left on a production-mode deploy (self-host compose sets NODE_ENV=production).
  process.env.NODE_ENV = "production";
  process.env.LOCAL_DEV_AUTH_SHORTCUTS = "true";
  pool = await getTestPool();
  const IORedis = (await import("ioredis")).default;
  redis = new IORedis(process.env.REDIS_URL ?? "redis://localhost:6379", { lazyConnect: true });
  await redis.connect();
  const { createServer } = await import("../server.ts");
  const stub = { emit: async () => {}, subscribe: () => () => {}, shutdown: async () => {} } as never;
  srv = createServer({
    pool,
    redis,
    eventBus: stub,
    eventStore: { append: async () => {}, getEvents: async () => [] } as never,
    port: 0,
  });
});

afterAll(async () => {
  if (!DB_AVAILABLE) return;
  srv.server.stop(true);
  redis.disconnect();
  await teardownPool();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe.skipIf(!DB_AVAILABLE)("production-mode server", () => {
  test("GET /dev/login-as is not mounted under NODE_ENV=production, even with the local flag", async () => {
    const res = await srv.server.fetch(new Request("http://localhost/dev/login-as/owner@example.test"));
    expect(res.status).toBe(404);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  test("the setup-code file is never served through /artifacts/", async () => {
    const file = resolve(process.cwd(), SETUP_CODE_RELATIVE_PATH);
    const existed = existsSync(file);
    if (!existed) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "TEST-CODE-0000\n", { mode: 0o600 });
    }
    try {
      for (const host of ["localhost", "127.0.0.1"]) {
        const res = await srv.server.fetch(new Request(`http://${host}/${SETUP_CODE_RELATIVE_PATH}`));
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(await res.text()).not.toContain("TEST-CODE");
      }
    } finally {
      if (!existed) rmSync(file, { force: true });
    }
  });
});
