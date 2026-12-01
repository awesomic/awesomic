import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type Redis from "ioredis";
import { getTestPool, isDbReachable, teardownPool } from "@/__tests__/setup.ts";
import { rejectCrossSiteCookieWrite } from "@/api/middleware/cross-site-write-guard.ts";
import { nativeLoginCodeKey } from "@/api/routes/native-login-exchange.ts";
import type { PgPool } from "@/db/pool.ts";
import { createAuthHandlers } from "../auth.ts";

const available = await isDbReachable();
const APP_ORIGIN = "https://studio.test";
const VERIFIER = "v".repeat(43);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

function makeStore() {
  const values = new Map<string, string>();
  return {
    async set(key: string, value: string) {
      values.set(key, value);
      return "OK";
    },
    async getdel(key: string) {
      const value = values.get(key) ?? null;
      values.delete(key);
      return value;
    },
    has(key: string) {
      return values.has(key);
    },
  };
}

let pool: PgPool;
let userId = "";
let store: ReturnType<typeof makeStore>;

beforeAll(async () => {
  if (!available) return;
  pool = await getTestPool();
  const seeded = await pool.query<{ id: string }>(
    "INSERT INTO users (email, name, email_verified) VALUES ($1, 'Native Exchange', TRUE) RETURNING id",
    [`native-exchange-${crypto.randomUUID()}@example.com`],
  );
  userId = seeded.rows[0]?.id ?? "";
});

beforeEach(() => {
  store = makeStore();
});

afterAll(async () => {
  if (!available) return;
  await pool.query("DELETE FROM sessions WHERE user_id = $1", [userId]);
  await pool.query("DELETE FROM user_sign_ins WHERE user_id = $1", [userId]);
  await pool.query("DELETE FROM memberships WHERE user_id = $1", [userId]);
  await pool.query("DELETE FROM teams WHERE slug = $1", [`personal-${userId}`]);
  await pool.query("DELETE FROM users WHERE id = $1", [userId]);
  await teardownPool();
});

async function seedCode(code: string): Promise<void> {
  await store.set(
    nativeLoginCodeKey(code),
    JSON.stringify({ userId, provider: "google", challenge: CHALLENGE, accountCreated: false }),
  );
}

function exchange(code: string, verifier = VERIFIER): Promise<Response> {
  const handlers = createAuthHandlers(pool, store as unknown as Redis, { openAiAdsConfig: null });
  return handlers.handleNativeLoginExchange(
    new Request(`${APP_ORIGIN}/api/auth/native/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP_ORIGIN },
      body: JSON.stringify({ code, code_verifier: verifier }),
    }),
  );
}

function exchangeBody(body: unknown): Promise<Response> {
  const handlers = createAuthHandlers(pool, store as unknown as Redis, { openAiAdsConfig: null });
  return handlers.handleNativeLoginExchange(
    new Request(`${APP_ORIGIN}/api/auth/native/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP_ORIGIN },
      body: JSON.stringify(body),
    }),
  );
}

describe.skipIf(!available)("native login exchange (real DB, in-memory Redis)", () => {
  test("valid code issues a bodyless cookie session for the stored user", async () => {
    const code = crypto.randomUUID();
    await seedCode(code);
    const response = await exchange(code);
    expect(response.status).toBe(302);
    expect(await response.text()).toBe("");
    expect(response.headers.get("set-cookie")).toContain("__Host-somic_session=");
    expect(await pool.query("SELECT 1 FROM sessions WHERE user_id = $1", [userId])).toHaveProperty("rowCount", 1);
  });

  test("wrong verifier burns the code, and replay stays invalid", async () => {
    const code = crypto.randomUUID();
    await seedCode(code);
    expect((await exchange(code, "x".repeat(43))).status).toBe(401);
    expect((await exchange(code)).status).toBe(401);
  });

  test("malformed requests return 400 without consuming a valid one-time code", async () => {
    const code = crypto.randomUUID();
    await seedCode(code);
    for (const body of [{ code }, { code, code_verifier: "short" }, "not-an-object"]) {
      expect((await exchangeBody(body)).status).toBe(400);
      expect(store.has(nativeLoginCodeKey(code))).toBe(true);
    }
    expect((await exchange(code)).status).toBe(302);
  });

  test("a successful code cannot be replayed", async () => {
    const code = crypto.randomUUID();
    await seedCode(code);
    expect((await exchange(code)).status).toBe(302);
    expect((await exchange(code)).status).toBe(401);
  });

  test("cross-origin requests are rejected before the exchange handler without consuming the code", async () => {
    const code = crypto.randomUUID();
    await seedCode(code);
    const response = rejectCrossSiteCookieWrite(
      new Request(`${APP_ORIGIN}/auth/native/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: "{}",
      }),
    );
    expect(response?.status).toBe(403);
    expect(response?.headers.get("set-cookie")).toBeNull();
    expect(store.has(nativeLoginCodeKey(code))).toBe(true);
  });
});
