/**
 * A published-site host serves user HTML only. Whatever the method, path or
 * label depth, it never reaches Studio's API — so a page on a site cannot,
 * for example, sign someone up or read the API on the site's own origin.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type Redis from "ioredis";
import {
  isUnderSitesBaseDomain,
  LOCAL_SITE_BASE_DOMAIN,
  VERCEL_APP_BASE_DOMAIN,
} from "@/api/lib/site-domain-helpers.ts";
import type { ServerInstance } from "@/api/server.ts";
import { cleanupAuth, getTestPool, isDbReachable, type PgPool, teardownPool } from "../../__tests__/setup.ts";

process.env.OPENROUTER_API_KEY ??= "test-openrouter-key";
const DB_AVAILABLE = await isDbReachable();

/** This instance's published-site domain, and its local Site alias domain ("" = none). */
const SITES = VERCEL_APP_BASE_DOMAIN;
const LOCAL = LOCAL_SITE_BASE_DOMAIN;
const localHosts = (...labels: string[]): string[] => (LOCAL ? labels.map((label) => `${label}.${LOCAL}`) : []);

describe("isUnderSitesBaseDomain", () => {
  test.each([
    `mysite.${SITES}`,
    `a.b.${SITES}`,
    `api.${SITES}`,
    `MySite.${SITES.toUpperCase()}.`,
    `mysite.${SITES}:443`,
    ...localHosts("mysite", "a.b"),
  ])("%s is a site host", (host) => {
    expect(isUnderSitesBaseDomain(host)).toBe(true);
  });

  test.each([
    ...new Set([SITES, ...(LOCAL ? [LOCAL] : []), "localhost", "127.0.0.1", `not${SITES}`]),
    null,
  ])("%s is not a site host", (host) => {
    expect(isUnderSitesBaseDomain(host)).toBe(false);
  });
});

let pool: PgPool;
let redis: Redis;
let srv: ServerInstance;

beforeAll(async () => {
  if (!DB_AVAILABLE) return;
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
  await cleanupAuth(pool);
  redis.disconnect();
  await teardownPool();
});

async function request(host: string, path: string, method = "GET", body?: unknown): Promise<Response> {
  return await srv.server.fetch(
    new Request(`http://${host}${path}`, {
      method,
      headers: { host, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

describe.skipIf(!DB_AVAILABLE)("site hosts never reach the API", () => {
  test.each([
    `nested.mysite.${SITES}`,
    ...localHosts("nosuchsite"),
  ])("POST /auth/register on %s is refused and creates no account", async (host) => {
    const email = `site-host-${crypto.randomUUID()}@example.test`;
    const res = await request(host, "/auth/register", "POST", { name: "X", email, password: "SiteHost1!" });

    expect(res.status).toBe(404);
    expect((await pool.query("SELECT 1 FROM users WHERE email = $1", [email])).rowCount).toBe(0);
  });

  test("API reads on a site host get the same bounded 404", async () => {
    for (const host of localHosts("nosuchsite")) {
      expect((await request(host, "/auth/admission")).status).toBe(404);
    }
    expect((await request(`a.b.${SITES}`, "/health")).status).toBe(404);
  });

  test("the app host itself still answers", async () => {
    expect((await request("localhost", "/auth/admission")).status).toBe(200);
  });
});
