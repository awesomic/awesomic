import { beforeAll, describe, expect, test } from "bun:test";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { parseOnboardingPatch, parseStoredOnboarding } from "@/onboarding/onboarding-state.ts";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "../../../__tests__/setup.ts";
import { createOnboardingHandlers, UPDATE_ONBOARDING_SQL } from "../onboarding.ts";

const DB_AVAILABLE = await isDbReachable();
const NOW = new Date("2026-09-24T10:00:00.000Z");

async function createUser(client: PgClient, disabled = false): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, name, disabled) VALUES ($1, 'x', 'Onboarding', $2) RETURNING id`,
    [`onboarding-${crypto.randomUUID()}@test.local`, disabled],
  );
  return rows[0]?.id ?? "";
}

async function apply(client: PgClient, userId: string, body: unknown) {
  const { rows } = await client.query<{ onboarding: unknown }>(UPDATE_ONBOARDING_SQL, [
    userId,
    JSON.stringify(parseOnboardingPatch(body, NOW)),
  ]);
  return rows[0] ? parseStoredOnboarding(rows[0].onboarding) : null;
}

describe.skipIf(!DB_AVAILABLE)("PATCH /auth/me/onboarding SQL", () => {
  let pool: PgPool;
  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("records the welcome on a first-run account", async () => {
    await withTx(pool, async (client) => {
      const userId = await createUser(client);
      expect(await apply(client, userId, { welcome: "skipped" })).toEqual({
        welcome: { status: "skipped", at: NOW.toISOString() },
      });
    });
  });

  test("keeps unrelated stored keys when the welcome changes", async () => {
    await withTx(pool, async (client) => {
      const userId = await createUser(client);
      await client.query(`UPDATE users SET onboarding = '{"legacy":true}'::jsonb WHERE id = $1`, [userId]);
      await apply(client, userId, { welcome: "done" });
      const { rows } = await client.query<{ onboarding: Record<string, unknown> }>(
        `SELECT onboarding FROM users WHERE id = $1`,
        [userId],
      );
      expect(rows[0]?.onboarding).toEqual({ legacy: true, welcome: { status: "done", at: NOW.toISOString() } });
    });
  });

  test("a disabled account cannot write", async () => {
    await withTx(pool, async (client) => {
      const userId = await createUser(client, true);
      expect(await apply(client, userId, { welcome: "done" })).toBeNull();
    });
  });
});

describe.skipIf(!DB_AVAILABLE)("PATCH /auth/me/onboarding handler", () => {
  let pool: PgPool;
  beforeAll(async () => {
    pool = await getTestPool();
  });

  function patch(client: PgClient, userId: string, status: string, impersonatedByUserId: string | null) {
    const { handleUpdateOnboarding } = createOnboardingHandlers(client, () => NOW);
    const req = new Request("http://test.local/auth/me/onboarding", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ welcome: status }),
    });
    return handleUpdateOnboarding(req, { userId, impersonatedByUserId } as AuthContext);
  }

  async function stored(client: PgClient, userId: string): Promise<unknown> {
    const { rows } = await client.query<{ onboarding: unknown }>(`SELECT onboarding FROM users WHERE id = $1`, [
      userId,
    ]);
    return rows[0]?.onboarding;
  }

  for (const status of ["skipped", "done"]) {
    test(`an impersonated ${status} answers OK but leaves the client's flags unchanged`, async () => {
      await withTx(pool, async (client) => {
        const userId = await createUser(client);
        const staffId = await createUser(client);
        const res = await patch(client, userId, status, staffId);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ onboarding: {} });
        expect(await stored(client, userId)).toEqual({});
      });
    });
  }

  test("the account's own session still saves", async () => {
    await withTx(pool, async (client) => {
      const userId = await createUser(client);
      const res = await patch(client, userId, "skipped", null);
      const welcome = { status: "skipped", at: NOW.toISOString() };
      expect(await res.json()).toEqual({ onboarding: { welcome } });
      expect(await stored(client, userId)).toEqual({ welcome });
    });
  });
});
